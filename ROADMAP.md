# Harness Manager (`hm`) — Roadmap & Ideas

Notes and planned features for `harness-manager`, combining our Windows + WSL updater/doctor core with the best ideas from adjacent GitHub tools in the multi-agent ecosystem.

---

## Shipped (v1.0)
- **Inventory & Version Tracking:** Auto-detect installed harnesses on Windows `PATH`, local/global `npm`, and managed launchers; check latest versions from npm, PyPI, and GitHub Releases with local caching.
- **One-Key Updater:** Update individual harnesses (`u`) or all outdated harnesses (`U`) with live streaming output.
- **Doctor & Cleanup:** Detect shadowed/duplicate installs (e.g., multiple `opencode` copies), VS Code shims (`copilot`), broken environments (`hermes pm repair`), and leftover `.old` / `.broken-*` artifacts with cleanup (`c`/`C`).
- **RAM-Safe WSL Support:** Inspect WSL distros without waking stopped VMs (`w` / `hm wsl --scan` to scan on demand).
- **Discover Tab:** Suggest popular AI coding harnesses not yet installed, with live GitHub stars, latest versions, and one-key install (`i`).

---

## Inspiration from Ecosystem Projects

| Project | What It Does Well | Idea to Adapt for `hm` |
|---|---|---|
| `philosophos/cc-switch-tui` | Unified config, API keys, and MCP server management across Claude, Codex, Gemini, OpenCode | **Config & MCP Inventory tab:** inspect auth status, MCP servers, and skills across all installed harnesses |
| `michaelricordeau/ccs` | Cross-harness session browser & quick resume (`~/.claude`, `~/.codex`, `opencode`) | **Recent Sessions & Disk Usage:** see total disk/cache footprint per harness and jump back into recent sessions |
| `kbwo/ccmanager` | Parallel session state monitoring & worktree awareness without requiring `tmux` | **Live Running Agents indicator:** detect currently active harness processes & RAM usage right in the TUI header |
| `topgrade-rs/topgrade` | Broad multi-ecosystem updating with clean dry-run and config overrides | **Custom harness config & release notes:** user-extensible `harnesses.json` + changelog preview before updating |
| `0xRaghu/claude-code-updater` | Pre-update version pinning & rollback awareness | **Smart backup retention:** optionally keep 1 latest `.old` binary for rollback while cleaning older ones |
| `akitaonrails/ai-memory` | Cross-harness shared context/skills portability | **Skills & Rules audit:** show installed skills/rules across `~/.agents`, `~/.claude`, `~/.gemini`, and `hermes` |

---

## Planned Phases

### Phase 2 — Config, MCP & Skills Inspector *(inspired by `cc-switch-tui`)*
- [x] Detect config directories & auth/login status per harness (`Configured` vs `Not configured`).
- [x] **MCP Server Overview (`hm mcp` / Ecosystem tab):** Parse MCP configs across Claude Code, Claude Desktop, Codex (TOML), OpenCode, Antigravity, Cursor, and Hermes (YAML), flagging shared entries and missing local binaries.
- [x] **Skills Inventory (`hm skills` / Ecosystem tab):** List installed agent skills across `~/.agents/skills`, `~/.claude/skills`, Antigravity, and Hermes.

### Phase 3 — Smarter Doctor, Changelogs & Custom Harnesses *(inspired by `topgrade`)*
- [x] **Interactive Duplicate Cleanup:** Remove shadowed global `npm` duplicates or local wrapper dirs + User `PATH` entries directly via `[d]`/`[D]`/`[x]` or `hm dedupe [id]`.
- [x] **Changelog / Release Notes Preview (`[v]` key / `hm changelog <id>`):** Fetch and display GitHub Release notes, npm release history, or PyPI summaries before updating.
- [x] **User Config (`config.json`):** Extensible `customHarnesses`, `pinnedVersions`, `ignoredHarnesses`, `updateOverrides`, and `keepLatestOldBackup` smart `.old` retention.
- [x] **Live Process & RAM Monitor (`hm ps` + TUI top bar & Inspector):** Show active AI harnesses, companion apps, and `vmmemWSL` RAM footprint.

### Phase 4 — Disk Footprint & Session Launcher *(inspired by `ccs` & `ccmanager`)*
- [x] Show data & cache disk usage per harness in Inspector with safe cache-pruning actions.
- [x] Browse recent sessions across Claude, Codex, Antigravity, and Hermes (`hm sessions` & Action Palette) and resume in a new Windows Terminal tab.

### Phase 5 — Packaging & Open-Source Release
- [x] Add `.gitignore`, `LICENSE` (MIT), and unit tests (`node --test`).
- [ ] Publish to GitHub with screenshots/demo GIF and optional `npm` / `winget` distribution.
