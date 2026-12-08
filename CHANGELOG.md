# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.7.0] - 2026-12-08

### Added
- **Local File Backup & Recovery (`#199`):** Built-in zero-dependency content-addressable backup store (`src/backup.js`, `src/cli/backup.js`, `src/tui/backup.js`) under `<configDir>/backups/` (`HM_BACKUP_DIR` override) storing gzipped blobs and `0600` manifests with atomic locking, strict exclusion of credential/auth/binary/oversized files, automatic pre-mutation undo snapshots (before `hm config reset`, `hm config purge`, and TUI duplicate skill or stale lock removal), `hm backup [create|list|show|diff|restore|export|delete|prune]`, and an interactive TUI Backups & Restore modal with redacted diffs and live config reload.
- **In-App Redacted Bug Report Modal (`#206`):** Added a secret-redacted bug report collector (`src/tui/bug-report.js`) with a scrollable preview modal, opt-out setting (`bugReportEnabled`), and browser or `github.com`-pinned `gh` issue submission.
- **Expanded `hm doctor` Hygiene Suite (`#152`, `#155`–`#159`):** Added cross-harness instruction precedence/shadowing detection (`CLAUDE.md` vs `AGENTS.md`, diverged sibling files, Codex 32 KiB / Claude line & char caps, component-wise `@import` validation, dangling symlinks, collapsed Markdown, and `SKILL.md` frontmatter integrity), auth override & stale base-URL conflict checks, Windows MCP `npx`/`cmd` path mangling & Codex TOML escaping checks, hook timeout & CRLF shebang checks, multi-GB harness state bloat alerts (`file-history`, Codex `sessions`/`turn-diffs`, `opencode.db`), project-scoped config validation, plaintext secret detection with zero value leakage, risky workspace approval warnings, and POSIX `0600` credential permission checks.
- **Bundled Utility Detection & Standalone `uv` Updates (`#213`):** Distinguished harness-bundled utilities from standalone installs, added standalone `uv self update` verification via `uv-receipt.json`, and wired parent-harness update/repair and checkout-isolated standalone install actions into the TUI Inspector and Action Menu.
- **In-Place Release & npm Self-Update (`#212`):** Extended `hm self-update` (`src/self-update.js`) beyond git checkouts to support release-installer archives and global `npm` installs in place, with GitHub release redirect fallback when the REST API is rate-limited.
- **TUI Pill Overflow, WSL Visibility & Inspector `archNote` (`#215`, `#216`):** Added horizontal pill-bar windowing with `‹`/`›` (`<`/`>`) overflow controls across Installed and Discover filter rails, improved Windows WSL discoverability, and rendered wrapped `archNote` details in the Inspector pane.
- **Static Tooling & Type Contracts (`#149`, `#222`):** Added Oxlint static linting (`HM_REQUIRE_OXLINT=1 npm run lint`), JSDoc `@typedef` contracts (`src/types.js`), and zero-dependency `tsc` `checkJs` verification (`npm run typecheck`, `jsconfig.typecheck.json`).

### Changed
- **Full Rename from `harness-manager` to `harness-mgr` (`#207`):** Renamed the GitHub repository to `ookla-ariel-ride/harness-mgr`, updated URLs, User-Agents, WinGet manifests, and installers (`~/.local/share/harness-mgr/app`, `%LOCALAPPDATA%\harness-mgr\app`), and added safe non-destructive automatic migration from legacy `harness-manager` config, cache, theme, registry-cache, and backup directories while preserving existing Windows `app/` installs and pinned pre-`2.7.0` self-update compatibility.
- **Modularized Core Codebase (`#148`, `#168`, `#178`):** Split `bin/hm.js` into `src/cli/*` (8 modules), `src/ecosystem.js` into `src/ecosystem/*` (7 modules), and `src/tui.js` into `src/tui/*` (19 modules), and deduplicated shared probe, path, arch-note, cleanup, scroll, and diff helpers.
- **Uninstall Documentation (`#238`):** Added copy-pasteable, marker-verified uninstall steps for Windows, Linux/macOS/WSL, `npm`, and WinGet directly below the Install instructions in `README.md`.

### Fixed
- **`TERM=dumb` Fallback & Uniform CLI `SIGINT`/`SIGTERM` Cleanup (`#150`):** Disabled ANSI escapes and fell back cleanly from the TUI to plain `hm status` under `TERM=dumb`, propagated `AbortSignal` cancellation across long CLI scans, fetches, and streaming updates (with process-group force-kill on second `Ctrl+C` and protected atomic-swap deferral with third-`Ctrl+C` escape hatch), and raised shared `AbortSignal` listener limits.
- **Companion Desktop App Detection (`#214`):** Added Ghostty, Superlogical Rex, and ChatGPT Desktop to the 24-app catalog (`113` total Discover entries), excluded the `claude-code` URL handler false positive, honored XDG `Hidden=true`, and propagated `archNote`.

## [2.6.1] - 2026-12-07

### Changed
- **npm Package Name (`#180`):** Renamed `package.json` `"name"` from `harness-manager` to `harness-mgr` to avoid colliding with an unrelated `harness-manager` package on npmjs.com (keeping `hm` and `harness-mgr` CLI commands unchanged and preserving legacy `harness-manager` upgrade compatibility in `scripts/install.sh` and `scripts/install.ps1`).
- **Faster `hm status` Startup (`#177`):** Skipped unnecessary full ecosystem scans and uncached utility version probes on `hm status`, and overlapped async ecosystem/version work so status checks complete faster.
- **Fresh-WSL Installer Ergonomics (`#187`):** Rejected `/mnt/*` Windows-interop `node` binaries in `scripts/install.sh` inside WSL, added `apt-get` fallback guidance for Debian/Ubuntu/WSL, and skipped the interactive WSL Nerd Font prompt unless `--install-font` is passed.

### Fixed
- **OpenCode v2 Installer, `--major` Upgrade & Pi npm Scope (`#200`):** Switched OpenCode's Linux/macOS/WSL installer from `https://opencode.ai/install` (locked to v1.19.x) to `https://opencode.ai/v2/install`, passed `opencode upgrade --major` when updating native OpenCode 1.x installs so upgrades don't silently skip, and updated Pi Coding Agent's default/WSL install and fallback update scope to `@earendil-works/pi-coding-agent`.
- **TUI Copy, Header Counts, Version Notices & LSP PATH Handling (`#173`):** Fixed `c` in Log Modals (copying the retained redacted buffer, up to 600 lines for live commands) and Item Details popups (copying full redacted item details, lifting the 512-char standalone JWT cap in `src/diff.js`), fixed the header update count, named failing harnesses in `Version checks incomplete` refresh notices, and corrected off-`PATH` messages and actions for Language Servers.
- **Doctor, Sessions, Diff, Desktop Probe & XDG Fonts (`#166`, `#167`, `#174`):** Grouped identical duplicate hooks into a single Doctor warning listing all locations, fixed Gemini data-size under-counting in `src/sessions.js`, fixed EOF newline-marker splits in `src/diff.js`, shared one timeout budget across `pwsh` and Windows PowerShell fallback in `src/desktop.js`, and added `$XDG_DATA_HOME/fonts` detection in `src/fonts.js`.
- **Windows Handoff Teardown & Coverage Test Stability (`#181`):** Drained Windows Job Objects cleanly before resolving handoff exit in `src/tui/handoff.js` and hardened parallel coverage tests against PID recycling and I/O spikes.
- **Pre-Commit Review Tooling (`#175`):** Tightened verdict prompting and standalone final-line `VERDICT: PASS` parsing in `scripts/adversarial-review.mjs` while keeping `VERDICT: BLOCK` fail-closed and honoring `CODEX_REVIEW_FAIL_OPEN=1` for signal-killed reviewers and Claude oversized-diff fallback.
- **Windows Desktop App Launch Hardening:** Resolved an absolute trusted `explorer.exe` path via `resolveWindowsExplorerExe` for MSIX app launches in `src/desktop.js`.

## [2.6.0] - 2026-12-07

### Added
- **macOS Parity & Cross-Platform Architecture Hardening (`#96`–`#98`, `#103`, `#106`–`#108`, `#120`, `#121`, `#129`, `#144`):** Added macOS `.app` desktop detection (XML and binary `bplist00` `Info.plist` parsing with fail-closed `CFBundleIdentifier` allowlists), Mach-O thin/Universal binary & Rosetta 2 inspection, `.app` Helper/Electron RAM attribution, Homebrew + `.app` CLI discovery, Linux `binfmt_misc` ARM64 emulation probing, PATH runtime binary arch inspection with nonblocking FIFO-safe reads, and Windows shim-local `node.exe` resolution.
- **Unified 6-Type Installed Tab, 110-Entry Catalog & 8-Category Skills (`#86`, `#95`, `#184`):** Unified `Installed` across all 6 Discover types (`CLI`, `APP`, `UTIL`, `MCP`, `SKL`, `LSP`), expanded `catalog/registry.json` to 110 validated entries with 8-category skill sub-filtering and refreshed star counts/radar snapshots (`catalog/history.json`), and added `Works with` compatibility hints plus `hm refresh` (`#77`, `#78`, `#89`).
- **Smart Duplicate Hashing, Hooks/Plugins, Skill Versions & Side-by-Side Diff Viewer (`#81`–`#84`, `#93`, `#110`, `#113`, `#114`, `#116`, `#134`, `#135`):** Added content-hash duplicate vs customized override detection for skills, `SKILL.md` frontmatter / `package.json` / manifest / skill-repo `.git/HEAD` version extraction, `hm hooks [--json]` and Ecosystem hooks/plugins/agents inspection, redacted unified & side-by-side diff modal (`v` / `hm skills --diff <name>`), disabled MCP display, `projectPath` flat MCP keys, zero-spawn npm + cached `versionArgs` LSP version detection, and Inspector `[d]` Doctor jump.
- **Startup & Runtime Performance (`#104`, `#124`, `#125`, `#128`, `#136`, `#147`):** Lazy-loaded `bin/hm.js` subcommands, added `(path, size, mtimeMs)` `binaryVersions` cache for utilities and LSPs, deferred Frame-1 TUI hydration with row-diff terminal flushing, propagated `AbortSignal` cancellation across `scanDesktopApps()` and `scanRunningProcesses()`, and offloaded `scanEcosystem()` to `node:worker_threads` (`src/ecosystem-worker.js`).
- **Opt-In Nerd Font Installer Support (`#117`, `#126`, `#170`):** Added Nerd Font detection and opt-in `-InstallFont` / `--install-font` installation to `scripts/install.ps1` and `scripts/install.sh`, extracting only the primary `JetBrainsMonoNerdFont` family (~38.6 MiB) while strictly enforcing 25 MiB per-file and 200 MiB total limits.
- **Interactive Handoff Supervision & Paste Guidance (`#87`, `#101`, `#111`, `#112`, `#118`, `#119`, `#123`, `#130`, `#146`, `#171`):** Replaced Windows suspended-launch Job Object attachment with atomic `PROC_THREAD_ATTRIBUTE_JOB_LIST` (`src/tui/handoff.js`), added platform-aware paste hints (`Cmd+V` / `Ctrl+V`) in Ask Agent handoff, and fixed POSIX `Ctrl+Z` job-control suspend/resume (`fg`/`bg`/termios restoration) on macOS and Linux.
- **Expanded Test, Fuzz, Snapshot & Pre-Release E2E Upgrade Infrastructure (`#56`–`#63`, `#105`, `#143`, `#151`, `#188`, `#196`):** Added injectable TTY TUI test harness, golden layout snapshots, latency/WSL-safety budgets, seeded ANSI/config fuzzers, automatic Claude Code fallback in `scripts/adversarial-review.mjs`, hermetic fake-binary upgrade E2E tests (`test/e2e-upgrades.test.js`), and a `workflow_dispatch`-only cross-platform real-upgrade pre-release smoke workflow (`.github/workflows/e2e-upgrades.yml` + `scripts/e2e-upgrade-smoke.mjs`) validating npm and Go upgrades with zero skipped targets.
- **CI, Triage & Supply-Chain Automation (`#122`, `#127`, `#131`, `#137`, `#169`, `#176`, `#182`, `#185`):** Wired SHA-pinned reusable issue triage with active-milestone enforcement and per-issue concurrency, added gated server-side auto-merge support (`REFRESH_PR_TOKEN`) to `refresh-registry.yml`, documented private vulnerability handling in `SECURITY.md`, and corrected npm provenance documentation.

### Fixed
- **Ecosystem, Hooks, MCPs & Symlink Hardening (`#92`, `#99`, `#100`, `#145`, `#154`, `#160`–`#163`, `#172`):** Prevented false broken-hook reports for global `$CLAUDE_PROJECT_DIR` hooks and combined short inline-code flags (`bash -lc`, `sh -ec`, `python3 -uc`), joined adjacent quoted/unquoted hook tokens, ignored stale `~/.claude.json` project MCP servers for deleted local directories without probing UNC/WSL paths, stopped reporting enclosing home/dotfiles repos as skill versions, enabled bounded symlink-resolved ecosystem config and `hm skills --diff` / TUI diff reads while preserving `O_NOFOLLOW` protection and refusing protected auth targets, and enforced TUI `renderFrame()` purity.
- **Scanner, Utilities & Architecture Reinstall (`#164`, `#165`):** Classified Homebrew Cellar Node utilities as `brew` (keeping `/opt/homebrew/lib/node_modules` and Linuxbrew `lib/node_modules` as `npm`), restored `npm install -g --cpu=<host>` reinstall actions for incompatible npm-installed binaries without emulation/Rosetta wording, and fixed Doctor fallback `incompatible` labeling.
- **CI & Platform Reliability (`#85`, `#132`, `#133`):** Resolved 11 TUI/CLI/backend audit bugs, fixed non-`C:` Windows `clip.exe` resolution, and isolated `PSModulePath` in Windows PowerShell 5.1 installer tests to eliminate CI `ModuleAnalysisCache` timeouts.

## [2.5.0] - 2026-12-06

### Added
- **Simple View default, categorized Preferences, and Welcome / What's New card (`#33`–`#38`):** Defaults `hm` to Simple View (two tabs, compact header, centered `Space`/`I` detail popup) with `V` / `--simple` / `--full` switching to Full View, a 2-pane categorized `P`/`,` Preferences dialog with `/` search and tri-state overrides, a first-run and upgrade Welcome / What's New card (`src/tui/welcome.js`), 7-bit ASCII icon/border mode (`--ascii`), Reduced Motion (`reducedMotion`), and CLI config parity (`hm config view|density|icons ascii|reduced-motion|whats-new`).
- **96-entry Discover catalog and weekly discovery radar (`#40`):** Expanded `catalog/registry.json` to 96 validated entries across Apps, Utilities, MCPs, Skills, LSPs, and Harnesses, added desktop detection records in `src/desktop.js` for all 8 newly added GUI apps (`kiro`, `void`, `trae`, `pearai`, `ollama`, `jan`, `anythingllm`, `cherry-studio`), added rolling star snapshots (`catalog/history.json`) and weekly candidate discovery (`scripts/discover-radar.mjs` + `.github/workflows/refresh-registry.yml`), and added `New & Hot` / `Trending` views in the TUI and `hm discover --new` / `--trending`.
- **Per-harness version cache and Frame-1 startup hydration (`#43`):** Hardened atomic `version-cache.json` (`0o600` temp writes, TOCTOU-free single-FD reads, disk-merge writes) storing installed binary signatures alongside latest versions so `hm` renders cached versions on frame 1, refreshes in the background or on `[r]`, and retains cached versions if a slow `--version` probe times out on an unchanged binary.
- **Dimmed live backdrop and drop shadow behind centered popups (`#44`):** Added grapheme-safe `sliceVisible()` and `compositeCenteredOverlay()` in `src/ansi.js` so centered popups render over a dimmed live TUI frame with a subtle 1-cell drop shadow (disabled under `NO_COLOR` and `icons: 'ascii'`), plus a scrollable Confirm modal so long target lists keep buttons visible.
- **TUI search highlighting, embedded scrollbars, floating toasts, and multi-select batch queue (`#45`–`#48`):** Added matched-character highlighting in `/` search, Preferences, and Command Palette (`highlightMatchedText`, `fuzzyMatchPositions`); proportional right-border scrollbars (`│`/`┃`, ASCII `|`/`#`) and focus-aware pane elevation in `renderBox()`; floating bottom-right auto-dismiss toast pills backed by a 50-entry `N` Activity & Notices modal; and multi-select checkboxes (`b`/`*`/`B`) with sequential `Update Selected (N)` / `Install Selected (N)` queues and determinate progress bars.
- **Native OSC 9;4 taskbar progress and OSC 0 title stack (`#49`):** Emits terminal progress on OSC 9;4-capable terminals (Windows Terminal, Ghostty, WezTerm, VS Code, ConEmu) and dynamic sanitized tab titles (`OSC 0`), saving and restoring the previous terminal title (`\x1b[22;0t` / `\x1b[23;0t`) and clearing progress on exit and signals.
- **GitHub supply-chain and community automation (`#39`):** Enabled Immutable Releases, branch/tag rulesets, `actions/attest-build-provenance` in `.github/workflows/release.yml`, categorized `.github/release.yml` notes, `.github/workflows/dependency-review.yml` with a zero-dependency guard, `.github/CODEOWNERS`, `CONTRIBUTING.md`, and `CODE_OF_CONDUCT.md`.
- **Coverage gate, unit expansion, integration suite, and CLI/PTY smoke suite (`#50`):** Added zero-dependency `npm run test:coverage` (`scripts/check-coverage.mjs`) across Node 20 and 22, expanded unit coverage (`test/unit-coverage.test.js`), added a 5-suite integration test (`test/integration.test.js`), and added an isolated CLI + Linux/macOS POSIX PTY smoke suite (`test/smoke.test.js`) wired into CI.

### Changed
- **Keybinding ergonomics (`#40`):** Mapped `P` (with `,` alias) to Preferences, `M` to Live Processes & Memory, and `K` to Doctor cache pruning.
- **Local-only AI agentic configs:** Untracked `AGENTS.md` and `docs/superpowers/*` from the remote repository and added agentic config/planning patterns to `.gitignore`.

### Fixed
- **Hermes Agent `--version` probe (`#40`):** Raised the Hermes probe timeout to `9000ms` and added `classifyHermesProbeResult()` so a slow probe that emits a parseable version before timing out is treated as healthy instead of `unknown / needs-repair` (and no longer flags its update lock as broken).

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

[Unreleased]: https://github.com/ookla-ariel-ride/harness-mgr/compare/v2.7.0...HEAD
[2.7.0]: https://github.com/ookla-ariel-ride/harness-mgr/compare/v2.6.1...v2.7.0
[2.6.1]: https://github.com/ookla-ariel-ride/harness-mgr/compare/v2.6.0...v2.6.1
[2.6.0]: https://github.com/ookla-ariel-ride/harness-mgr/compare/v2.5.0...v2.6.0
[2.5.0]: https://github.com/ookla-ariel-ride/harness-mgr/compare/v2.4.0...v2.5.0
[2.4.0]: https://github.com/ookla-ariel-ride/harness-mgr/compare/v2.3.0...v2.4.0
[2.3.0]: https://github.com/ookla-ariel-ride/harness-mgr/compare/v2.2.0...v2.3.0
[2.2.0]: https://github.com/ookla-ariel-ride/harness-mgr/compare/v2.1.0...v2.2.0
[2.1.0]: https://github.com/ookla-ariel-ride/harness-mgr/compare/v2.0.0...v2.1.0
[2.0.0]: https://github.com/ookla-ariel-ride/harness-mgr/compare/v1.0.0...v2.0.0
[1.0.0]: https://github.com/ookla-ariel-ride/harness-mgr/releases/tag/v1.0.0
