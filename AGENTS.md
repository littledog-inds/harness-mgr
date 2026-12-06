# AGENTS.md — Harness Manager (`hm`)

Working guide and architectural contract for AI coding agents working in `harness-manager`.

## Project Overview

- **Repository:** `https://github.com/ookla-ariel-ride/harness-manager` (`main` branch)
- **Runtime:** Zero-dependency Node.js (`>= 20.0.0`) ES Modules (`"type": "module"`). Keep `package.json` `dependencies` empty.
- **Entry Points:**
  - CLI & subcommand router: `bin/hm.js`
  - Interactive 4-tab TUI: `src/tui.js` + `src/tui/input.js`, `src/tui/modals.js`, `src/tui/ecosystem.js`, `src/tui/doctor.js`, `src/tui/settings.js`, `src/tui/palette.js`
  - Core modules: `src/ansi.js`, `src/themes.js`, `src/platform.js`, `src/config.js`, `src/catalog.js`, `src/scanner.js`, `src/arch.js`, `src/desktop.js`, `src/wsl.js`, `src/versions.js`, `src/updater.js`, `src/fonts.js`, `src/processes.js`, `src/ecosystem.js`, `src/doctor.js`, `src/discover.js`, `src/registry.js`, `src/self-update.js`, `src/sessions.js`
  - Curated offline-first catalog: `catalog/registry.json` (64 curated entries)
  - Packaging & workflows: `packaging/winget/`, `.github/workflows/ci.yml`, `.github/workflows/release.yml`, `.github/workflows/secrets.yml`, `.github/workflows/refresh-registry.yml`
  - Scripts & tooling: `scripts/lint.mjs` (`npm run lint`), `scripts/install.ps1`, `scripts/install.sh`, `scripts/capture-screenshot.mjs`, `scripts/adversarial-review.mjs` (wired via `.githooks/pre-commit`)
  - Unit tests: `test/hm.test.js` (`npm test` -> `node --test`, 38+ isolated tests)

## Non-Negotiable Invariants

1. **Zero Runtime Dependencies:** Never add npm runtime dependencies. Prefer built-in Node.js modules (`node:fs`, `node:child_process`, `node:test`, `node:util`, `Intl.Segmenter`).
2. **RAM-Safe WSL2:** NEVER wake stopped WSL2 distros during startup or routine scans (`listWslDistros()` uses `wsl.exe --list --verbose` only; live scans run only for already-running distros or explicit user request).
3. **Security & Zero Secret Leaks:**
   - Never invoke shells with interpolated user/remote input (`shell: false`, strict arg arrays).
   - Remote registry (`src/registry.js`) enforces HTTPS-only (including manual redirect validation), 512 KB streaming byte limit, strict install-only grammar per package manager, and deterministic labels derived from `[cmd, ...args]`.
   - Never dump raw credential/auth files (`auth.json`, `oauth_creds.json`) or OpenCode LSP env/args in CLI or TUI previews.
   - Never infer shared-directory `.old`/`.broken-*` deletion ownership from untrusted `customHarnesses.commands`.
4. **TUI Design & Unicode Discipline:**
   - Keep `renderFrame()` pure (no filesystem or network I/O during draw).
   - Measure/truncate/wrap text using `src/ansi.js` grapheme cell-width helpers (`visibleLength`, `truncateVisible`, `padRight`, `wrapText`), preserving BMP Nerd Font PUA at 1 cell, expanding tabs, and respecting `NO_COLOR`.
   - Always restore terminal state (alt-screen, cursor, raw mode, mouse tracking) on exit and signals.
   - Keep modularizing `src/tui.js` (put new Ecosystem/Doctor/Modal code in `src/tui/*.js`).
5. **Testing, Linting & Codex Adversarial Review:**
   - Run `npm run lint` (syntax, relative ESM imports, `package.json` allowlist & zero-dep guard, `catalog/registry.json` validation, and Gitleaks) and `npm test` (38+ isolated tests; never touch real user config/cache or live GitHub in CLI tests).
   - **Always commit through the live pre-commit hooks** (`gitleaks protect --staged` + `scripts/adversarial-review.mjs --pre-commit`). On a fresh clone, activate hooks with `npm run setup:hooks` and verify `git config core.hooksPath` before committing — do NOT bypass with `--no-verify` on releases.
   - **3-Round Codex Cap:** Run at most **3 rounds** of Codex adversarial review per commit/task; fix confirmed `P0`/`P1` (and high-value `P2`) findings across those rounds, and log anything surfaced beyond round 3 as a GitHub issue so development keeps moving.

## Installed Agent Skills

Relevant global skills available for this repo:
- `tui-design` — TUI layouts, focus/input safety, bracketed paste, `NO_COLOR`, terminal restoration
- `nodejs-cli-best-practices` — 41-point Node.js CLI audit & development reference
- `codex-adversarial-review` — Independent adversarial code review via local `codex review`
- `verification-before-completion` — Run verification commands before claiming completion

## Current State & Backlog

See `ROADMAP.md` and GitHub Issues for the active backlog (local `memory-bank/` notes are gitignored).
