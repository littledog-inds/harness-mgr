# Progress Log — Harness Manager (`hm`)

## Shipped Releases

| Version | Commit | Highlights |
|---|---|---|
| **v1.0.0** | `37aaf6c` | Unified `[1] Installed` tab (`CLI`/`TUI`/`APP` badges), universal Row 4 filter pills & sort modes, 17 built-in TUI themes (`src/themes.js`) + `[t]` live Theme Selector, Grok Build CLI support, initial Codex review fixes |
| **v2.0.0** | `562defe` | Dynamic process & AI RAM tracking (`buildDynamicProcessRegistry` in `src/processes.js`), 2x HiDPI Nerd Font TUI screenshots (`scripts/capture-screenshot.mjs`) embedded in `README.md` |
| **v2.1.0** | `45309af` | Dynamic self-version (`hm --version`) & safe `hm self-update` (`src/self-update.js`), clickable top-bar chips + `[P]` Live Processes & RAM modal, auto-updating Discover registry (`catalog/registry.json` + `src/registry.js`) with `addedAt` / `NEW` badges |
| **v2.2.0** | `3476221` | 3-pane App-Store `[2] Discover` layout (`Categories \| Items \| Inspector`), Language Server (LSP) detection (`scanLsps`, `hm lsp`) & 12 Discover LSP installs, 10+ items per category, configurable `discoverLimitPerCategory` (`[L]`, `hm config discover-limit`), `[H]` hide installed |
| **v2.3.0** | `01c9720` | Hardened remote registry installer grammar & URL-scoped atomic cache, hardened `hm self-update`, modularized `src/tui/input.js` & `src/tui/modals.js`, `Intl.Segmenter` Unicode grapheme width & $O(n)$ `wrapText`, safe allowlisted LSP config previews, Zed & LM Studio detection, GitHub Actions CI matrix, 17 isolated tests — **passed live Codex CLI pre-commit review (`VERDICT: PASS`)** |

## Open GitHub Issues (Post-v2.3.0)

- [#1](https://github.com/ookla-ariel-ride/harness-manager/issues/1) — Rework Ecosystem tab into a 3-pane local stack explorer
- [#2](https://github.com/ookla-ariel-ride/harness-manager/issues/2) — Fold standalone WSL tab into unified 4-tab layout + Discover WSL install
- [#3](https://github.com/ookla-ariel-ride/harness-manager/issues/3) — Expand Doctor diagnostics (config validation, ecosystem health, cache bloat, PATH hygiene & report)
- [#4](https://github.com/ookla-ariel-ride/harness-manager/issues/4) — Add unified Settings modal (`[,]`) & CLI parity for all config options
- [#5](https://github.com/ookla-ariel-ride/harness-manager/issues/5) — Polish in-TUI self-update (keyboard trigger & one-key in-place restart)
- [#6](https://github.com/ookla-ariel-ride/harness-manager/issues/6) — Add global searchable Command Palette (`:` / `Ctrl+P`) across all TUI tabs
- [#7](https://github.com/ookla-ariel-ride/harness-manager/issues/7) — Repo hygiene & tooling (Gitleaks, zero-dep linter, `.gitignore`/`.gitattributes`, `jsconfig.json`, `SECURITY.md`, `CHANGELOG.md`)
- [#8](https://github.com/ookla-ariel-ride/harness-manager/issues/8) — CLI & TUI best-practices audit upgrades (TTY color, prompt gating, POSIX exit `2`, bracketed paste, completion)
- [#9](https://github.com/ookla-ariel-ride/harness-manager/issues/9) — Prerequisite-checking installer scripts (`install.ps1` & `install.sh`) & agent-ready README Quick Install
- [#10](https://github.com/ookla-ariel-ride/harness-manager/issues/10) — Package manager distribution (`npm` publish workflow & `winget` manifest)
- [#11](https://github.com/ookla-ariel-ride/harness-manager/issues/11) — Extend `hm wsl --scan` to detect LSPs inside WSL distros
- [#12](https://github.com/ookla-ariel-ride/harness-manager/issues/12) — Load user-defined custom theme JSON files from `hm` config directory
- [#13](https://github.com/ookla-ariel-ride/harness-manager/issues/13) — Follow-up polish from `v2.3.0` Codex review
