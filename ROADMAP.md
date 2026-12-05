# Harness Manager (`hm`) — Roadmap & Milestones

Tracking shipped releases and upcoming work for `harness-manager` (zero-dependency Node.js TUI & CLI for Windows, WSL, and Linux).

---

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

---

## Upcoming (`v2.4` & Backlog)

Tracked in [GitHub Issues](https://github.com/ookla-ariel-ride/harness-manager/issues) and [memory-bank/activeContext.md](./memory-bank/activeContext.md):

- [ ] **Ecosystem 3-Pane Local Stack Rework ([#1](https://github.com/ookla-ariel-ride/harness-manager/issues/1)):** Section rail (`All`, `Issues`, `MCP`, `Skills`, `LSP`, `Configs & Auth`, `Rules`), grouped MCP sync matrix, dynamic columns, harness pivot, and actionable controls.
- [ ] **Unified 4-Tab Layout & WSL Integration ([#2](https://github.com/ookla-ariel-ride/harness-manager/issues/2)):** Fold standalone WSL tab into `[1] Installed` (`WSL` pill + top-bar chip) and add "Install into WSL" to Discover.
- [ ] **Expanded Doctor Diagnostics ([#3](https://github.com/ookla-ariel-ride/harness-manager/issues/3)):** Config syntax validation, ecosystem broken-link triage, cache bloat & lockfile alerts, `PATH` hygiene, toolchain checks, batch native doctors, and `hm doctor --report`.
- [ ] **Unified Settings Modal (`[,]`), Self-Update Relaunch & Command Palette ([#4](https://github.com/ookla-ariel-ride/harness-manager/issues/4), [#5](https://github.com/ookla-ariel-ride/harness-manager/issues/5), [#6](https://github.com/ookla-ariel-ride/harness-manager/issues/6)).**
- [ ] **Repo Hygiene, CLI/TUI Best Practices & One-Command Installers ([#7](https://github.com/ookla-ariel-ride/harness-manager/issues/7), [#8](https://github.com/ookla-ariel-ride/harness-manager/issues/8), [#9](https://github.com/ookla-ariel-ride/harness-manager/issues/9), [#13](https://github.com/ookla-ariel-ride/harness-manager/issues/13)):** Gitleaks, zero-dep linter, `.gitignore`/`.gitattributes`/`jsconfig.json`, `scripts/install.ps1` & `scripts/install.sh`.
- [ ] **Future Milestones ([#10](https://github.com/ookla-ariel-ride/harness-manager/issues/10), [#11](https://github.com/ookla-ariel-ride/harness-manager/issues/11), [#12](https://github.com/ookla-ariel-ride/harness-manager/issues/12)):** `npm`/`winget` publishing, WSL live LSP scan, and user custom theme JSON files.

---

## Inspiration from Ecosystem Projects

| Project | What It Does Well | Adapted in `hm` |
|---|---|---|
| `philosophos/cc-switch-tui` | Unified config, API keys, and MCP server management across Claude, Codex, Gemini, OpenCode | Config, MCP, Skills & LSP Ecosystem tab + CLI (`hm mcp`, `hm skills`, `hm lsp`) |
| `michaelricordeau/ccs` | Cross-harness session browser & quick resume (`~/.claude`, `~/.codex`, `opencode`) | Recent sessions browser (`hm sessions`), disk footprint inspector, and safe cache pruning |
| `kbwo/ccmanager` | Parallel session state monitoring & worktree awareness without requiring `tmux` | Live running agents & dynamic AI RAM header chips + interactive RAM modal (`hm ps`) |
| `topgrade-rs/topgrade` | Broad multi-ecosystem updating with clean dry-run and config overrides | Extensible `config.json` (`customHarnesses`, `updateOverrides`, pins) & release notes preview (`hm changelog`) |
| `0xRaghu/claude-code-updater` | Pre-update version pinning & rollback awareness | Version pinning (`hm config pin`) & smart retention of 1 newest `.old` backup binary |
| `akitaonrails/ai-memory` | Cross-harness shared context/skills portability | Unified skills audit across `~/.agents/skills`, `~/.claude/skills`, Antigravity, and Hermes |
