# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- `AGENTS.md` and `memory-bank/` (`activeContext.md`, `progress.md`) for agent onboarding and milestone continuity.
- Gitleaks secret scanning configuration (`.gitleaks.toml`), hardened local pre-commit hook (`.githooks/pre-commit`), and dedicated trusted-base GitHub Actions workflow (`.github/workflows/secrets.yml`).
- Repository hygiene files: agent-safe `.gitignore`, `.gitattributes`, `.editorconfig`, `jsconfig.json`, and this `CHANGELOG.md`.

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

[Unreleased]: https://github.com/ookla-ariel-ride/harness-manager/compare/v2.3.0...HEAD
[2.3.0]: https://github.com/ookla-ariel-ride/harness-manager/compare/v2.2.0...v2.3.0
[2.2.0]: https://github.com/ookla-ariel-ride/harness-manager/compare/v2.1.0...v2.2.0
[2.1.0]: https://github.com/ookla-ariel-ride/harness-manager/compare/v2.0.0...v2.1.0
[2.0.0]: https://github.com/ookla-ariel-ride/harness-manager/compare/v1.0.0...v2.0.0
[1.0.0]: https://github.com/ookla-ariel-ride/harness-manager/releases/tag/v1.0.0
