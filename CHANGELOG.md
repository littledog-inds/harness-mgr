# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.4.0] - 2026-12-05

### Added
- **3-Pane `[4] Ecosystem` Stack Explorer (`src/tui/ecosystem.js`, `#1`):** Section rail (`All`, `Issues`, `MCP Servers`, `Skills`, `LSP`, `Configs & Auth`, `Rules & Instructions`), `[G]` grouped MCP cross-harness sync matrix, `[H]` hide unconfigured entries, `[b]` harness pivot, dynamic columns, quick actions (`o`/`p`/`i`/`d`), and CLI parity (`hm ecosystem`, `hm rules`, `hm mcp --grouped`).
- **Expanded `[3] Doctor` Diagnostics (`src/doctor.js`, `src/tui/doctor.js`, `#3`, `#28`):** JSON/JSONC/TOML/YAML config syntax validation (including TOML array comma tracking and YAML scalar/collection indentation), broken MCP/LSP and off-`PATH` LSP checks, cache bloat (`> 250 MB`) & stale lockfile alerts, User `PATH` hygiene & core toolchain checks, boolean-only auth presence (with `n/a` status for harnesses declaring no auth), `[B]` batch native doctors, `[P]` cache prune, `[R]` copy redacted report, and `hm doctor --report` / `--json`.
- **Unified Settings Modal & CLI Config Parity (`src/tui/settings.js`, `#4`, `#26`, `#28`):** `[,]` modal covering all 11 `config.json` keys with masked Registry URL credential editing, clamped wheel scrolling, atomic `replaceConfigSafe()` resets, symlink-safe `hm config purge`, and `hm config ignore <id> <on|off>`.
- **Global Searchable Command Palette & Self-Update Relaunch (`src/tui/palette.js`, `#5`, `#6`):** Fuzzy-searchable `:` / `Ctrl+P` Command Palette across all tabs, keyboard `Ctrl+U` self-update (`--no-mouse` friendly), and one-key `[R]` **"Restart hm now"** in-place relaunch.
- **One-Command Release Installers (`scripts/install.ps1`, `scripts/install.sh`, `#9`, `#21`):** Prerequisite-checking Windows and Linux/macOS/WSL GitHub Release archive installers (`-Yes`/`--yes`, `-Version`/`--version`, `-CheckOnly`/`--check-only`, `-Git`/`--git`) with handle-pinned junction-safe cleanup, `REG_EXPAND_SZ`-preserving `PATH` updates, symlink-aware normalization, exact-path `renameSync` swaps, and agent-ready Quick Install instructions in `README.md`.
- **CLI & TUI Best Practices (`#8`, `#23`, `#26`):** Auto-disabled ANSI colors on non-TTY + `--no-color`, `--debug` stderr diagnostics, `hm completion <pwsh|bash|zsh>`, scoped `<cmd> --help`, POSIX exit code `2`, bracketed paste demuxing across `>500ms` chunk pauses, serialized `AbortSignal`-aware async clipboard writes, shell-quoted manual resume commands, `SIGHUP` terminal restoration, `[FOLLOW]`/`[PAUSED]` log scroll indicator, and safe OSC-8 links.
- **Registry CLI, Automated Refresh & 64-Item Catalog (`#14`, `#26`):** `hm registry status`, `hm registry update`, `hm discover --update`, weekly `.github/workflows/refresh-registry.yml` (with conditional `--pre-commit` Codex review gate), and expanded Discover utilities (`ripgrep`, `fd`, `fzf`, `jq`, `yq`, `bat`, `git-delta`, `gh`, `uv`, `gitleaks`, `eza`, `lazygit`).
- **WSL LSP Detection & Custom JSON Themes (`#11`, `#12`):** `hm wsl --scan` detects and caches Linux LSPs (including OpenCode LSP configs) offline in `wsl-cache.json`; `<configDir>/themes/*.json` loads validated user custom themes tagged `[custom]` in `[t]` Theme Selector and `hm config theme list`.
- **Package Manager Distribution & Repo Tooling (`#7`, `#10`, `#16`, `#17`):** Tag-triggered `npm` provenance + GitHub Release (`SHA256SUMS.txt`) workflow (`.github/workflows/release.yml`), WinGet 1.6 manifests (`packaging/winget/`), zero-dep `npm run lint` (`scripts/lint.mjs`), `SECURITY.md`, `AGENTS.md`, Dependabot + pinned auto-merge, Gitleaks config (`.gitleaks.toml`), `.gitignore`/`.gitattributes`/`.editorconfig`/`jsconfig.json`, and 46 isolated tests.

### Changed
- **Unified 4-Tab TUI Layout (`#2`):** Folded the standalone Windows `WSL` tab into `[1] Installed` via the `WSL` filter pill and clickable top-bar chip (`Installed`, `Discover`, `Doctor`, `Ecosystem`), and added **"Install into WSL"** actions in `[2] Discover`.
- **Registry & Config Storage (`#13`, `#15`):** Switched remote registry cache to per-URL hashed atomic cache files, enforced atomic `saveConfig()` writes with explicit error reporting, and kept `renderFrame()` strictly pure with `<60x18` layout clamping.

### Fixed
- **Ecosystem, Scanner & Cross-Platform Edge Cases (`#13`, `#15`):** Hardened malformed MCP command parsing, workspace-relative LSP detection, Gemini `httpUrl` and `env.PATH` lookups, Linux merged-bin `zed` vs ZFS Event Daemon disambiguation, `Intl.Segmenter` no-ICU fallback + `⏱`/`⏲` glyph widths, per-stream partial-line tracking in `bin/hm.js`, TTY/CI prompt gating in `hm dedupe` and `hm config purge`, and async request-ID guards on modals/WSL scans.

### Security
- **Zero-Leak Previews, CodeQL Zero-Alert Baseline & Hardened Secret Gates (`#13`, `#15`, `#16`, `#17`, `#21`, `#23`, `#26`, `#28`):** Resolved all CodeQL Code Scanning alerts (eliminated `ComSpec` shell dispatch via trusted active-installation `resolveWindowsCmdExe()` and CWD-excluding `PATH` resolution, replaced TOCTOU file checks with single-FD `fstatSync` + bounded reads, clamped `config.json` writes to `0600` with secret-safe parse errors and dangling-symlink resolution, fixed regex anchoring and full-string sanitization, and pinned third-party Actions), redacted inline space-separated `--flag value` arguments and YAML comment URLs in LSP/MCP previews, blocked symlink preview escapes, enforced `SAFE_REPO_RE` dot-segment guards and `set -o pipefail` for bash/WSL pipelines, and hardened Gitleaks pre-commit/CI scanning with external-PATH resolution, SHA-keyed raw blob export, and binary-with-NUL scanning.

## [2.3.0] - 2026-12-05

### Added
- Cross-platform GitHub Actions CI (`.github/workflows/ci.yml`) running recursive JS/MJS syntax checks and `npm test` across `ubuntu-latest`, `windows-latest`, and `macos-latest` on Node.js 20 and 22.
- Zero-dependency `Intl.Segmenter` Unicode grapheme display-width measurement (`src/ansi.js`) supporting CJK wide chars, Unicode nonspacing/combining marks, ZWJ/VS16 emoji (`👩‍💻`, `⚙️`), text-presentation symbols (`©`, `™`), tab expansion, ANSI-crossing truncation, and linear $O(n)$ `wrapText`.
- Modular TUI split: extracted SGR mouse/key demuxer (`src/tui/input.js`) and modal/overlay builders (`src/tui/modals.js`) out of `src/tui.js`.
- Zed Editor and LM Studio detection in `src/desktop.js` (including Linux `gio launch` / `gtk-launch` fallback and ZFS daemon `zed` disambiguation).

### Changed
- Hardened `hm self-update` (`src/self-update.js`, `bin/hm.js`): keeps `hm self-update --json` read-only by default (requiring `--apply` to mutate), verifies the expected release version after pulling, bounds JSON progress log entries/bytes, and strips repository-location `GIT_*` overrides while verifying the checkout root.
- Improved Discover and Install resolution: applied `applyDiscoverCategoryLimit` after filtering, search, and sorting; added remote-registry refresh fallback on lookup misses and explicit cross-category exact-ID conflict errors in `hm install`.
- Isolated CLI tests in `test/hm.test.js` from host config/cache and live GitHub network calls, and tightened symlink test assertions.

### Fixed
- Fixed `buildDynamicProcessRegistry()` in `src/processes.js` to read `loadConfig().customHarnesses` and excluded shared launchers (`java`, `dotnet`, `ruby`, `go`, `cargo`, etc.) from RAM tracking.
- Fixed malformed OpenCode LSP `command` parsing in `src/ecosystem.js`, preserved distinct OpenCode LSP blocks keyed separately, preferred Windows `.exe`/`.cmd` launchers over POSIX shims, and excluded broken LSPs from Discover's installed badge.
- Preserved case sensitivity on Linux/macOS for `.old` backup retention (`src/updater.js`) and restricted shared-directory cleanup prefixes (`src/scanner.js`) to built-in catalog harnesses plus explicit `cleanupPrefixes` opt-in.
- Moved Windows-only `winget` commands in `catalog/registry.json` to `installWin` and updated `util-ast-grep` `checkCmd` to `ast-grep`.

### Security
- Hardened remote registry validation (`src/registry.js`): enforced strict install-only syntax per allowed package manager (`npm`, `uv`, `cargo`, `winget`, `rustup`, `go`), rejected arbitrary execution subcommands (`npm exec`, `uv run`, `go run`, `npx`), local dirs/tarballs (`.`, `.tgz`, `.whl`, `example@.`), non-HTTPS redirects, and responses over 512 KB (streaming cap before decoding). Derived labels deterministically from `[cmd, ...args]`, stripped ANSI/OSC/control codes globally, and persisted caches per validated HTTPS URL with atomic renames.
- Replaced raw OpenCode config file dumps on LSP `v` preview (`src/tui.js`) with a strict allowlisted metadata summary omitting command arguments and masking environment values.

## [2.2.0] - 2026-12-05

### Added
- 3-pane App-Store `[2] Discover` redesign (`Categories | Items | Inspector`) with `[H]` Hide Installed toggle and `[L]` per-category cap cycling (`10 → 20 → All`).
- Language Server (LSP) detection (`scanLsps`, `hm lsp`, Ecosystem `LSP` pill) across `PATH`, tool bins, and OpenCode config blocks, plus 12 curated LSP installs in Discover.
- Expanded `catalog/registry.json` to 10+ items per category across Apps, Utilities, MCPs, Skill packs, and LSPs.
- Configurable `discoverLimitPerCategory` setting (`hm config discover-limit <N|all>`, `hm discover --limit <N|all>`, default `10`).

### Changed
- Expanded `test/hm.test.js` to 17 tests covering LSP scanning, Discover category limits, CLI flags, and 3-pane TUI layout bounds.
- Added 2x HiDPI 3-pane Discover screenshot (`docs/screenshot-discover.png`) to `README.md`.

## [2.1.0] - 2026-12-05

### Added
- Dynamic self-version (`hm --version`) and safe git fast-forward `hm self-update` (`src/self-update.js`) with clickable top-bar update chip.
- Clickable top-bar metric chips and `[P]` Live Processes & RAM breakdown modal.
- Offline-first, auto-updating Discover registry (`catalog/registry.json`, `src/registry.js`) with 6-hour local caching, `addedAt` dates, `NEW` badges, and custom `hm config registry <https|default>` URL support.

## [2.0.0] - 2026-12-05

### Added
- Dynamic running process & AI RAM tracking (`src/processes.js`, `hm ps`) derived automatically from catalog harnesses, companion desktop apps, and `customHarnesses`.
- Automated 2x HiDPI Nerd Font TUI screenshot generator (`scripts/capture-screenshot.mjs`) producing `docs/screenshot-installed.png` and `docs/screenshot-themes.png`.

### Changed
- Embedded authentic TUI screenshots in `README.md`.

## [1.0.0] - 2026-12-05

### Added
- Unified `[1] Installed` tab combining CLI harnesses, Agent TUIs, and Companion Desktop Apps with explicit `CLI`, `TUI`, and `APP` badges.
- Universal Row 4 filter pills (`[g]`), sort modes (`[s]`), live search (`/`), and scrollable Inspector across all tabs.
- 17 built-in TUI themes (`src/themes.js`) with live-preview `[t]` Theme Selector and `hm config theme`.
- Cross-platform harness detection (18+ harnesses including Grok Build CLI), concurrent npm/PyPI/GitHub version checks, PE/ELF/MSIX architecture mismatch detection, interactive deduplication (`hm dedupe`), environment repair (`hm repair`), smart `.old` backup retention, and RAM-safe WSL2 inspection.
- Ecosystem MCP server (JSON/TOML/YAML) and Skills inventory (`hm mcp`, `hm skills`), release notes previews (`hm changelog`), disk/cache pruning, and recent coding session browser (`hm sessions`).

### Security
- Enforced `shell: false` execution, safe `cmd.exe` batch shim quoting, symlink-safe cache pruning, URL credential redaction, protected auth file previews, and Codex CLI adversarial pre-commit review (`scripts/adversarial-review.mjs`).

[Unreleased]: https://github.com/ookla-ariel-ride/harness-manager/compare/v2.4.0...HEAD
[2.4.0]: https://github.com/ookla-ariel-ride/harness-manager/compare/v2.3.0...v2.4.0
[2.3.0]: https://github.com/ookla-ariel-ride/harness-manager/compare/v2.2.0...v2.3.0
[2.2.0]: https://github.com/ookla-ariel-ride/harness-manager/compare/v2.1.0...v2.2.0
[2.1.0]: https://github.com/ookla-ariel-ride/harness-manager/compare/v2.0.0...v2.1.0
[2.0.0]: https://github.com/ookla-ariel-ride/harness-manager/compare/v1.0.0...v2.0.0
[1.0.0]: https://github.com/ookla-ariel-ride/harness-manager/releases/tag/v1.0.0
