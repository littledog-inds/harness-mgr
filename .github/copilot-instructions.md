# harness-mgr — Copilot Code Review Instructions

Engineering, security, and maintainability invariants for `littledog-inds/harness-mgr` (`hm`).

## Review Focus (High Signal Only)

- Flag concrete security bugs, TOCTOU races, subprocess injection, cross-OS defects (Windows, macOS, Linux, WSL2), data loss, secret leakage, and broken edge cases.
- Skip style/formatting nitpicks already enforced by `npm run lint` (Oxlint), `npm run typecheck`, `actionlint`, and `zizmor`.

## Runtime & WSL2 Memory Safety

- **Zero runtime dependencies:** Keep `"dependencies": {}` in `package.json` (no `peerDependencies`, `optionalDependencies`, or `bundledDependencies`). Runtime code (`bin/`, `src/`) targets Node.js `>=20.0.0` ESM stdlib only.
- **RAM-safe WSL2 execution:** Avoid unbounded concurrent spawns, uncapped stdout/stderr buffers, uncapped recursive walks, or loading arbitrarily large files into memory. Use bounded concurrency, chunked reads, and capped capture buffers (`src/subprocess.js`).

## Subprocess Security

- **`shell: false` everywhere:** Use explicit argv arrays (`execFile`/`spawn` or `src/subprocess.js`) with `shell: false`. Flag `shell: true`, `exec`/`execSync`, or `sh -c`/`cmd /c`/`powershell -Command` string interpolation.
- **Exit & teardown hygiene:** Signal exits (`code === null, signal !== null`) must never map to `0` (`normalizeExitOutcome`). Tear down timed-out child process trees cleanly (`terminateChildProcess`).

## Filesystem Security, Atomic Writes & TOCTOU

- **Atomic `0600` writes (replaceable data):** Configs, secrets, state, backups, and caches must use `writeFileAtomic` (`src/fs-safe.js`): exclusive sibling temp file (`O_CREAT | O_EXCL`), POSIX mode `0o600`, best-effort `fsync`, atomic rename with bounded Windows retries, and temp cleanup. Never use rename-replace for mutual-exclusion lockfiles; use no-replace lock acquisition (`src/file-lock.js`).
- **TOCTOU / `file-system-race` guards:** Open sensitive files with `O_NOFOLLOW`, `O_NONBLOCK`, and `O_NOCTTY` where supported, verify `fstat` (`isFile()`, `dev`, `ino`, `size`), and reuse the open handle instead of check-then-act on paths. Reject FIFOs/special files before reads, reject UNC/SMB paths (`\\server\share`) before filesystem access, and never create predictable files directly in `os.tmpdir()`.

## TUI Architecture

- **Pure `renderFrame()`:** `renderFrame()` and `buildFrame()` in `src/tui/render.js` (and called panel/modal builders) must remain pure: zero filesystem, subprocess, or network I/O, no timers, and no hidden side effects.
- **Redaction:** Previews, diagnostics, bug reports, error inboxes, and troubleshooting output must redact tokens, credentials, and host home paths before display or persistence.

## Modularity, Release & CI Security Gates

- **`.size-ratchet.json` caps:** File and function baselines may only shrink or be removed (`npm run lint:size:update`), never raised. Extract cohesive modules instead of inflating existing files.
- **Never edit `CHANGELOG.md` on feature/fix/chore PRs:** `CHANGELOG.md` is release-PR only. Keep generated outputs (`man/hm.1`, `types/*.d.ts`, trust index) synced when sources change.
- **Never disable or bypass gates:** Flag changes weakening pre-commit review, Oxlint, Typecheck, Gitleaks, CodeQL, `actionlint`, `zizmor --offline`, `hostile-env`, or fail-closed `scripts/ci-changes.mjs`.
- **Workflow security:** Pin remote Actions and remote reusable workflows to 40-char SHAs (local `./.github/workflows/...` calls inherit the caller commit), ban `secrets: inherit`, set minimal `permissions` and `persist-credentials: false`, require `timeout-minutes` on runner jobs (`runs-on:`, not `jobs.<id>.uses`), and never execute untrusted PR code in `pull_request_target` / `workflow_run`.
