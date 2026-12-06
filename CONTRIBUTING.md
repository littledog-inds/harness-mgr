# Contributing to Harness Manager (`hm`)

Thanks for helping improve Harness Manager! This repository follows a few strict engineering invariants so `hm` stays fast, secure, and zero-dependency across Windows, WSL2, Linux, and macOS.

## Prerequisites

- **Node.js >= 20** (ESM only; zero runtime `npm` dependencies)
- **Git**, **Gitleaks**, and **OpenAI Codex CLI** (`codex` on `PATH`) — required for the live `.githooks/pre-commit` workflow (`npm run setup:hooks`)

## Local Setup

```bash
git clone https://github.com/ookla-ariel-ride/harness-manager.git
cd harness-manager
npm run setup:hooks   # enables .githooks/pre-commit (Gitleaks + Codex review)
npm run lint          # syntax, relative ESM imports, package.json, catalog/registry.json, Gitleaks
npm test              # isolated node:test suite (zero host HOME/PATH/network/WSL side effects)
```

## Non-Negotiable Rules

1. **Zero runtime dependencies:** `package.json` `dependencies`, `optionalDependencies`, `peerDependencies`, and `bundledDependencies` must remain empty.
2. **RAM-safe WSL2:** Never wake stopped WSL2 distros during startup, routine scans, or tests.
3. **Security & zero secret leaks:** Always use `shell: false` with explicit argument arrays, keep remote registry installs strictly within the allowlisted grammar in `src/registry.js`, never print raw credential/auth files or OpenCode LSP env/args, and keep config writes atomic (`0600`).
4. **Pure TUI rendering:** `renderFrame()` in `src/tui.js` must perform zero filesystem, network, or subprocess I/O during draw, use grapheme-safe helpers from `src/ansi.js`, respect `NO_COLOR` and `icons: 'ascii'`, and restore terminal state cleanly on exit/signals.
5. **Catalog entries (`catalog/registry.json`):** Every new entry must pass `validateRegistryPayload()` (`npm run lint`) matching the schema of existing entries of the same type — verified `githubRepo` / `homepage`, `skillRepo` (`owner/repo`) for installable skills, and allowlisted `install` / `installWin` commands (`npm`, `uv`, `cargo`, `winget`, `rustup`, `go`) for non-skill categories where applicable.

## Pull Request Process

1. Create a focused branch off `main` and add isolated tests in `test/hm.test.js` for new behavior or bug fixes.
2. Run `npm run lint` and `npm test` locally until both pass with zero failures.
3. Commit through the repository pre-commit hook (never bypass with `--no-verify`).
4. Open a PR using the repository PR template and link any resolved issue with `Closes #<number>`.

## Security Reports

Please do **not** open public issues for security vulnerabilities. Follow [SECURITY.md](./SECURITY.md) to submit a private GitHub Security Advisory.
