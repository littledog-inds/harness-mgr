# Active Context — Harness Manager (`hm`)

*Last updated: 2026-12-05*

## Where We Stopped

- **Just shipped:** **`v2.3.0`** (commit `01c9720`, GitHub Release: https://github.com/ookla-ariel-ride/harness-manager/releases/tag/v2.3.0).
- **Codex Pre-Commit Gate:** Passed cleanly (`VERDICT: PASS`, zero `--no-verify`).
- **Tests:** 17/17 passing (`npm test`), 25 JS/MJS files syntax-checked, GitHub Actions CI matrix added (`.github/workflows/ci.yml`).
- **Local Dev Tools Newly Installed on Host:**
  - `typescript-language-server` & `typescript` (globally via `npm install -g`; now shows `on PATH` in `hm lsp`)
  - `gitleaks.exe` (installed via winget; ready to wire into `.githooks/pre-commit` & CI)
  - `nodejs-cli-best-practices` skill (`~/.agents/skills/nodejs-cli-best-practices`, alongside `tui-design` & `codex-adversarial-review`)
  - Note: `rust-analyzer.exe` is installed at `C:\Users\jimsi\.cargo\bin\rust-analyzer.exe` (`off PATH`).

## Next Release Target: `v2.4.0` (Tracked in GitHub Issues `#1`–`#13`)

### Recommended Batch 1 — Foundations, Tooling & Installers
1. **Issue #7 (mostly done)** — Already completed: `.gitignore` (including agentic harness artifacts), `.gitleaks.toml` + hardened `.githooks/pre-commit` & `.github/workflows/secrets.yml`, `.gitattributes`, `.editorconfig`, `jsconfig.json`, `CHANGELOG.md` (Keep a Changelog 1.1.0). Remaining in #7: zero-dep `npm run lint` (`scripts/lint.mjs`) and `SECURITY.md`.
2. **Issue #9** — Prerequisite-checking installer scripts (`scripts/install.ps1` for Windows, `scripts/install.sh` for Linux/macOS/WSL) + agent-ready Quick Install in `README.md`.
3. **Issue #8** — CLI & TUI best-practices audit fixes: auto-disable color on non-TTY + `--no-color`, TTY/CI prompt gating in `cmdDedupe`, POSIX exit code `2` & subcommand `--help`, `package.json` `"files"` allowlist, bracketed paste protection (`\x1b[?2004h`/`l`), `SIGHUP` restoration, async request IDs on `openReleaseNotesModal`/`scanTargetWslDistro`, `hm completion`, `--debug`, crash bug-report URL, `[FOLLOW]`/`[PAUSED]` log indicator, OSC-8 links.
4. **Issue #13** — Non-blocking `v2.3.0` Codex review polish: per-URL hashed atomic cache files in `src/registry.js`, `Intl.Segmenter` no-ICU fallback + `⏱`/`⏲` width fix in `src/ansi.js`, merged-bin Linux `zed` check, workspace-relative LSP detection & space-separated `--flag value` redaction in `src/ecosystem.js`, per-stream partial-line tracking in `bin/hm.js`.

### Recommended Batch 2 — UI Overhaul (`v2.4.0`)
5. **Issue #1** — Rework `[5] Ecosystem` tab into a 3-pane local stack explorer (`src/tui/ecosystem.js`): `All`, `Issues`, `MCP Servers` (grouped + Cross-Harness Sync Matrix + bare-command PATH checks), `Skills`, `LSP`, `Configs & Auth` (split Auth vs Config + `[H]` hide unset), `Rules & Instructions` (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `SOUL.md`), `[b]` harness pivot, dynamic columns, `o`/`p`/`i`/`d` actions, and CLI parity (`hm ecosystem`, `hm rules`, `hm mcp --grouped`).
6. **Issue #2** — Fold standalone `[4] WSL` tab into unified 4-tab layout on Windows (`WSL` pill in `[1] Installed` + clickable top-bar chip + "Install into WSL" in `[2] Discover`).
7. **Issue #3** — Expand `[3] Doctor` (`src/tui/doctor.js`): JSON/TOML/YAML config syntax validation, broken MCP/LSP & off-PATH LSP triage, cache bloat (`> 250 MB`) & stale lockfiles, User `PATH` hygiene & core toolchains, zero-leak auth check, batch native doctors, and `hm doctor --report`.
8. **Issue #4** — Unified `[,]` Settings modal for all 11 config keys in `src/config.js` + `hm config ignore` / `hm config reset`.
9. **Issue #5** — Self-update UX polish: keyboard trigger (`--no-mouse` friendly) + one-key **"Restart hm now"** in-place relaunch.
10. **Issue #6** — Global searchable Command Palette (`:` / `Ctrl+P`) across all tabs.

- **Future Milestones (Backlog):**
  - **Issue #10** — Package manager distribution (`npm` publish workflow with provenance & Windows `winget` manifest).
  - **Issue #11** — Extend `hm wsl --scan` to detect LSPs inside WSL distros.
  - **Issue #12** — Load user-defined custom theme JSON files from `<configDir>/themes/*.json`.
  - **Issue #14** — Add `hm registry update` / `hm registry status` CLI commands & automated weekly `catalog/registry.json` refresh PR workflow.
  - **Issue #15** — Additional repo-wide Codex hardening (`SAFE_REPO_RE` dot-segment guard, malformed MCP command safety, `saveConfig()` write errors, pure `renderFrame()`, Linux clipboard/sessions, `pipefail`, CLI test `HOME`/`PATH` isolation).
  - **Issue #16** — Deep Gitleaks hook & CI edge cases (absolute `git` path on Windows, SHA-keyed raw blob export, non-LFS worktree materialization, binary-with-NUL raw blob scanning in CI).

## Environment & Workflow Reminders

- **Host OS:** Windows 11 ARM64 (16 GB RAM), PowerShell `pwsh`, Node.js `v26.12.1`, GitHub CLI (`gh`) authenticated as `ookla-ariel-ride`.
- **Workspace Path:** `C:\Users\jimsi\OneDrive\Documents\GitHub\harness-manager` (note: default shell cwd may be `C:\Users\jimsi`; pass `git -C` or `cd` explicitly).
- **Screenshots:** `node .\scripts\capture-screenshot.mjs` uses headless Edge (`@font-face` JetBrainsMono Nerd Font).
- **Parallel Subagents:** When implementing multi-issue batches, assign strictly disjoint file ownership across subagents, run `npm test` + `node --check`, and run the final commit through the live Codex adversarial pre-commit hook.
