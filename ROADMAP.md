# Harness Manager (`hm`) Roadmap and Milestones

Tracking shipped releases and planned work for `harness-manager`, a zero-dependency Node.js TUI and CLI for Windows, macOS, WSL, and Linux.

## Shipped Milestones

### v1.0 — Core Inventory, Updater, Doctor & Ecosystem Foundation
- **Inventory & Version Tracking:** Auto-detect installed harnesses on Windows `PATH`, local/global `npm`, and managed launchers; check latest versions from npm, PyPI, and GitHub Releases with local caching; PE/ELF/MSIX architecture mismatch detection.
- **One-Key Updater & Repair:** Update individual harnesses (`u`) or all outdated harnesses (`U`) with live streaming output and cancellation; repair broken environments (`hm repair`) and run native doctors (`claude doctor`, `codex doctor`, `hermes doctor`).
- **Doctor, Dedupe & Smart Cleanup:** Interactive duplicate removal (`hm dedupe`), off-`PATH` detection with User `PATH` repair, and smart `.old` backup retention (`keepLatestOldBackup`).
- **RAM-Safe WSL Support:** Inspect WSL distros without waking stopped VMs (`w` / `hm wsl --scan` on demand, `S` / `hm wsl --stop` to free `vmmemWSL` RAM).
- **Ecosystem, Changelogs & Sessions:** MCP server inspector (`hm mcp`), agent skills inventory (`hm skills`), release notes preview (`hm changelog`), disk/cache pruning, local session browser & resume (`hm sessions`), and extensible user `config.json`.

### v2.0 — 17-Theme Selector, Expanded Discover, Grok CLI & Live AI RAM
- **Live 17-Theme Selector (`[t]` / `hm config theme`):** Built-in truecolor & ANSI-16 palettes (Copper Slate, Catppuccin Mocha, Tokyo Night, Gruvbox, Nord, Dracula, and more) with live preview and persistence.
- **Expanded Discover Catalog:** Unified discovery across CLIs, Agent TUIs, Desktop Apps, Utilities (e.g., Tokenade), MCP servers, and Skill packs.
- **Grok Build CLI Support:** Native & npm detection, version checking, and update routing for Grok CLI.
- **Dynamic Process & AI RAM Tracking:** Automatically derives tracked executables from the harness catalog, desktop apps, and `customHarnesses` without false-positive generic runtimes (`node.exe`, `.cmd`).
- **README Visuals:** Automated TUI screenshot capture (`Installed`, `Discover`, and `Theme Selector` views).

### v2.1 — Self-Update, Clickable Top Chips & Auto-Updating Registry
- **Built-in Self-Update (`hm self-update`):** Checks GitHub Releases for new `hm` versions, shows a clickable top-bar update chip in the TUI, and safely fast-forwards git checkouts.
- **Clickable Top-Bar Chips & Live RAM Modal:** Clickable header indicators for AI RAM and running processes opening an interactive live process/RAM inspector modal.
- **Auto-Updating Discover Registry:** Remote `catalog/registry.json` sync with local caching, `"NEW"` badges for recently added entries, and strict schema/HTTPS/installer command allowlist validation.

### v2.2 — 3-Pane Discover, LSP Support & Expanded Test Coverage
- **3-Pane App-Store Discover Redesign:** Category rail (`All`, `New`, `CLIs`, `Apps`, `Utilities`, `MCP`, `Skills`, `LSP`), item list, and inspector pane with quick toggle buttons for hiding installed items and adjusting limits.
- **Language Server (LSP) Detection & Installs (`hm lsp`):** Scans `PATH`, language tool bins, and OpenCode `lsp` config blocks to detect installed, off-`PATH`, and broken LSP servers, plus one-key installs from Discover.
- **Configurable Discover Category Limit:** Customize items shown per category via `hm config discover-limit <N|all>`, `--limit N`, or directly in the Discover rail (default `10`).
- **Expanded Test Suite (17+ Tests):** Native `node --test` coverage across architecture parsing, semver, ANSI layout, catalog/discover/registry security, LSP scanning, process tracking, CLI flags, and full multi-tab TUI frame/hit-map verification.

### v2.3 — Security Hardening, Modular TUI, Unicode Width & CI
- **Remote Registry & Self-Update Hardening:** Strict install-only package-manager grammar (`npm`, `uv`, `cargo`, `winget`, `rustup`, `go`), HTTPS-only redirects, streaming 512 KB byte cap, URL-scoped atomic cache, and hardened `hm self-update` (strips repository-location `GIT_*` overrides, verifies checkout root & expected version, keeps `--json` read-only unless `--apply`).
- **Modular TUI & Safe LSP Previews:** Extracted `src/tui/input.js` and `src/tui/modals.js`, added allowlisted LSP config previews (omitting command args and masking env values; inline space-separated array-arg hardening tracked in `#13`), Zed Editor & LM Studio detection, and case-safe `.old` backup retention.
- **Unicode Grapheme Display Width & CI:** Zero-dependency `Intl.Segmenter` grapheme width measurement with linear $O(n)$ `wrapText`, tab expansion, and cross-platform GitHub Actions CI (`ubuntu-latest`, `windows-latest`, `macos-latest` on Node.js 20 & 22).

### v2.4 — 3-Pane Ecosystem, Unified 4-Tab WSL, Expanded Doctor, Settings, Palette & Packaging
- [x] **Ecosystem 3-Pane Local Stack Rework ([#1](https://github.com/ookla-ariel-ride/harness-manager/issues/1)):** Extracted `src/tui/ecosystem.js` with section rail (`All`, `Issues`, `MCP Servers`, `Skills`, `LSP`, `Configs & Auth`, `Rules & Instructions`), `[G]` grouped MCP sync matrix, `[H]` hide unconfigured, `[b]` harness pivot, dynamic columns, actionable controls (`o`/`p`/`i`/`d`), and CLI parity (`hm ecosystem`, `hm rules`, `hm mcp --grouped`).
- [x] **Unified 4-Tab Layout & WSL Integration ([#2](https://github.com/ookla-ariel-ride/harness-manager/issues/2)):** Folded standalone WSL tab into `[1] Installed` (`WSL` filter pill + clickable top-bar chip on Windows) and added **"Install into WSL"** in `[2] Discover`.
- [x] **Expanded Doctor Diagnostics ([#3](https://github.com/ookla-ariel-ride/harness-manager/issues/3)):** Added `src/doctor.js` + `src/tui/doctor.js` with JSON/JSONC/TOML/YAML config syntax validation, broken MCP/LSP & off-`PATH` LSP triage, cache bloat (`> 250 MB`) & stale lockfile alerts, User `PATH` hygiene & core toolchain checks, boolean-only auth presence, `[B]` batch native doctors, `[P]` cache prune, `[R]` redacted report copy, and `hm doctor --report` / `--json`.
- [x] **Unified Settings Modal, Self-Update Relaunch & Command Palette ([#4](https://github.com/ookla-ariel-ride/harness-manager/issues/4), [#5](https://github.com/ookla-ariel-ride/harness-manager/issues/5), [#6](https://github.com/ookla-ariel-ride/harness-manager/issues/6)):** Added `[,]` Settings modal (`src/tui/settings.js`) covering all 11 config keys plus `hm config ignore`/`reset`/`purge`, `Ctrl+U` keyboard self-update + `[R]` **"Restart hm now"** in-place relaunch, and global searchable `:` / `Ctrl+P` Command Palette (`src/tui/palette.js`).
- [x] **Repo Hygiene, CLI/TUI Best Practices & One-Command Installers ([#7](https://github.com/ookla-ariel-ride/harness-manager/issues/7), [#8](https://github.com/ookla-ariel-ride/harness-manager/issues/8), [#9](https://github.com/ookla-ariel-ride/harness-manager/issues/9), [#16](https://github.com/ookla-ariel-ride/harness-manager/issues/16)):** Added zero-dep `npm run lint` (`scripts/lint.mjs`), `SECURITY.md`, hardened Gitleaks pre-commit/CI gates, `scripts/install.ps1` & `scripts/install.sh` release installers, non-TTY color suppression / `--no-color`, `--debug`, `hm completion <pwsh|bash|zsh>`, POSIX exit code `2`, scoped `<cmd> --help`, bracketed paste protection, `SIGHUP` restoration, and `[FOLLOW]`/`[PAUSED]` log indicator.
- [x] **Packaging, WSL LSPs, Custom Themes, Registry CLI & Hardening ([#10](https://github.com/ookla-ariel-ride/harness-manager/issues/10), [#11](https://github.com/ookla-ariel-ride/harness-manager/issues/11), [#12](https://github.com/ookla-ariel-ride/harness-manager/issues/12), [#13](https://github.com/ookla-ariel-ride/harness-manager/issues/13), [#14](https://github.com/ookla-ariel-ride/harness-manager/issues/14), [#15](https://github.com/ookla-ariel-ride/harness-manager/issues/15)):** Added `npm` provenance release workflow (`.github/workflows/release.yml`) + WinGet 1.6 manifests (`packaging/winget/`), WSL live & cached LSP detection, user custom JSON themes (`<configDir>/themes/*.json`), expanded 64-item Discover catalog, `hm registry status`/`update` + weekly refresh workflow, and repo-wide Codex hardening across 38 isolated tests.

### v2.5: Simple View, Discover Radar, TUI Polish, Version Cache, and Test Overhaul
- [x] **Simple View, Categorized Preferences, Welcome Card & ASCII Mode ([#33](https://github.com/ookla-ariel-ride/harness-manager/issues/33)–[#38](https://github.com/ookla-ariel-ride/harness-manager/issues/38)):** Default Simple View (`V` / `--simple` / `--full`), 2-pane `P`/`,` Preferences dialog with `/` search, Welcome / What's New card, 7-bit ASCII mode (`--ascii`), Reduced Motion, and CLI parity.
- [x] **GitHub Supply-Chain & Community Automation ([#39](https://github.com/ookla-ariel-ride/harness-manager/issues/39)):** Immutable Releases, branch/tag rulesets, `actions/attest-build-provenance`, `.github/release.yml`, `dependency-review.yml` zero-dep guard, `CODEOWNERS`, `CONTRIBUTING.md`, and `CODE_OF_CONDUCT.md`.
- [x] **96-Entry Discover Catalog, Weekly Radar & Hermes Probe Fix ([#40](https://github.com/ookla-ariel-ride/harness-manager/issues/40)):** 96 curated catalog items, desktop detection for 8 new GUI apps, rolling star-velocity radar (`catalog/history.json`, `scripts/discover-radar.mjs`), `New & Hot` / `Trending` views, `P`/`M`/`K` keybind ergonomics, and Hermes `--version` probe fix.
- [x] **Version Cache, Dimmed Popup Backdrop & OSC 9;4 / OSC 0 ([#43](https://github.com/ookla-ariel-ride/harness-manager/issues/43), [#44](https://github.com/ookla-ariel-ride/harness-manager/issues/44), [#49](https://github.com/ookla-ariel-ride/harness-manager/issues/49)):** Atomic `version-cache.json` Frame-1 hydration with unchanged-binary timeout fallback, grapheme-safe dimmed live backdrop + drop shadow behind centered popups, scrollable Confirm modal, and OSC 9;4 taskbar progress + title stack save/restore.
- [x] **Search Highlighting, Border Scrollbars, Toast Notices & Batch Multi-Select ([#45](https://github.com/ookla-ariel-ride/harness-manager/issues/45)–[#48](https://github.com/ookla-ariel-ride/harness-manager/issues/48)):** Matched-character highlighting in `/` search and Command Palette, proportional right-border scrollbars and focus-aware pane elevation, floating bottom-right toast pill + `N` Activity & Notices modal, and `b`/`*`/`B` multi-select sequential batch queues with determinate progress bar.
- [x] **Coverage Gate, Unit Expansion, Integration & CLI/PTY Smoke Suite ([#50](https://github.com/ookla-ariel-ride/harness-manager/issues/50)):** Zero-dep `npm run test:coverage` (`scripts/check-coverage.mjs`), `test/unit-coverage.test.js`, `test/integration.test.js`, and `test/smoke.test.js` with live Linux/macOS POSIX PTY testing wired into CI.

## Future Ideas (Post-`v2.5`)

Tracked in [GitHub Issues](https://github.com/ookla-ariel-ride/harness-manager/issues):

- [ ] **Testing & Quality Hardening ([#56](https://github.com/ookla-ariel-ride/harness-manager/issues/56)–[#63](https://github.com/ookla-ariel-ride/harness-manager/issues/63)):** Injectable TTY stream harness for `src/tui.js` event-loop tests, `termios`/`SIGWINCH`/`SIGINT` POSIX PTY checks, expanded `bin/hm.js` `--dry-run` matrix, local `node:http` mock server suite, automated CI tests for `install.sh`/`install.ps1`, deterministic seeded fuzzing for ANSI and config parsers, golden layout snapshots + latency/WSL-safety budgets, and exact Node 20 event-count coverage floors.
- [ ] **WinGet `microsoft/winget-pkgs` Submission & Native Windows Launcher:** Ship `hm.exe` portable zip assets attached to GitHub Releases and submit `packaging/winget/` to `microsoft/winget-pkgs`.
- [ ] **macOS Homebrew Formula / Tap:** Automated release formula for `brew install harness-manager`.
- [ ] **Cross-Harness MCP Sync Actions:** One-key copy/sync of an MCP server entry from one harness config to another directly from the Ecosystem sync matrix.
- [ ] **Plugin / Hook Inspection:** Surface Claude Code, Codex, and OpenCode hooks and plugins alongside Skills and Rules in `[4] Ecosystem`.

## Inspiration from Ecosystem Projects

| Project | What It Does Well | Adapted in `hm` |
|---|---|---|
| `philosophos/cc-switch-tui` | Unified config, API keys, and MCP server management across Claude, Codex, Gemini, OpenCode | Config, MCP, Skills & LSP Ecosystem tab + CLI (`hm mcp`, `hm skills`, `hm lsp`) |
| `michaelricordeau/ccs` | Cross-harness session browser & quick resume (`~/.claude`, `~/.codex`, `opencode`) | Recent sessions browser (`hm sessions`), disk footprint inspector, and safe cache pruning |
| `kbwo/ccmanager` | Parallel session state monitoring & worktree awareness without requiring `tmux` | Live running agents & dynamic AI RAM header chips + interactive RAM modal (`hm ps`) |
| `topgrade-rs/topgrade` | Broad multi-ecosystem updating with clean dry-run and config overrides | Extensible `config.json` (`customHarnesses`, `updateOverrides`, pins) & release notes preview (`hm changelog`) |
| `0xRaghu/claude-code-updater` | Pre-update version pinning & rollback awareness | Version pinning (`hm config pin`) & smart retention of 1 newest `.old` backup binary |
| `akitaonrails/ai-memory` | Cross-harness shared context/skills portability | Unified skills audit across `~/.agents/skills`, `~/.claude/skills`, Antigravity, and Hermes |
