# Contributing to Harness Manager (`hm`)

[README](./README.md) › Contributing

Thanks for helping improve Harness Manager. This repository follows a small set of engineering rules so `hm` stays fast, secure, and free of runtime dependencies across Windows, WSL2, Linux, and macOS.

**Audience:** Anyone sending a pull request.

## Prerequisites

- Node.js `>= 20` (ESM only, zero runtime `npm` dependencies)
- Git, Gitleaks, and OpenAI Codex CLI (`codex` on `PATH`) for the live `.githooks/pre-commit` workflow (`npm run setup:hooks`)
- Optional external static-analysis tools on `PATH`: `oxlint` (`npm i -g oxlint`), `actionlint` and `zizmor` (`brew install actionlint zizmor`) for `npm run lint`, and TypeScript `tsc` (`npm i -g typescript`) for `npm run typecheck`

## Local setup

```bash
git clone https://github.com/littledog-inds/harness-mgr.git
cd harness-mgr
npm run setup:hooks      # enables .githooks/pre-commit (Gitleaks + Codex review)
npm run lint             # syntax, ESM imports, empty catch blocks, Oxlint, package.json, registry, Gitleaks, CodeQL patterns, actionlint, zizmor
npm run typecheck        # optional checkJs static type verification via external tsc (jsconfig.typecheck.json)
npm test                 # runs all unit, integration, and CLI/PTY smoke suites
npm run test:coverage    # runs all suites with built-in Node coverage table and threshold check
npm run man:check        # man/hm.1 matches the CLI metadata
npm run api:check        # types, docs/api.md, JSDoc {@link}/@see references, and docs/api.md links match the public API
npm run trust:check      # docs/trust-index.md matches the boundary annotations
npm run release:check    # pre-release version, changelog, link, pack, screenshot freshness, and narrative-doc count audit
```

The pre-commit review runs once at a time per worktree and HEAD, including across Windows and WSL on a shared checkout. A second `git commit` is blocked while it runs. A claim left by a killed hook clears itself on the next commit (after up to 15 seconds if its process cannot be checked). On Windows, force-killing the hook can leave subprocesses of the reviewer running; end them by hand. The round counter is still kept per user cache, so Windows and WSL count rounds separately.

If the reviewer leaves out the final `VERDICT:` line, a structured `Severity: CRITICAL` or `Severity: HIGH` marker in its report blocks the commit. Otherwise the hook resumes the same Codex or Claude session and asks only for the verdict line, as long as the staged snapshot has not changed. An unclear answer still blocks. For this, pre-commit Claude reviews keep their session on disk. Every reviewer call prints a `[codex-review] usage {...}` JSON line with input, cache write, cache read, and output tokens, so review cost can be measured from the hook log.

From round 2 on, when `TYPESAFE_API_KEY` is set, a blocked round's HIGH findings are compared with earlier rounds' findings by Jev (`jev-1.14.0`). If Jev scores a finding as the same defect as an earlier one (Noul 0.8 or higher), the hook stops the loop: the next commit is refused until a maintainer resets it with `HM_REVIEW_RESET_ROUNDS=1`. The check only adds a stop. It never passes or softens a review, and a missing key, a timeout (10 seconds), or an API error leaves the normal round loop unchanged. The round state keeps redacted one-line summaries of each round's HIGH findings (secrets, home paths, and the host name removed). These summaries, which still name repository files and describe the code, are sent to `api.typesafe.ai` for the check. Set `HM_REVIEW_REPEAT_CHECK=0` to turn the check off.

Individual test suites can be run with `npm run test:unit`, `npm run test:integration`, and `npm run test:smoke`. `npm run test:cli:matrix` runs every documented command and flag against its help and docs, `npm run test:smoke:remote` drives the TUI through `hm remote` in a sandbox, `npm run test:fuzz:remote` throws 200 seeded random keys, clicks, and resizes at a sandboxed TUI, `npm run test:e2e:mcp` drives `hm mcp-server` over stdio in a sandbox, `npm run test:e2e:lifecycle` installs and uninstalls an MCP server, a skill, and a utility in a sandbox, `npm run test:fuzz-monkey:lifecycle` runs a seeded random walk of the install, fault, doctor, fix, uninstall, backup, and restore lifecycle in a sandbox with fake package managers, `npm run test:fuzz-monkey:downlevel` seeds outdated harnesses and ecosystem items and checks that random `hm update` walks really update them, `npm run test:e2e:upstream` checks that the real `claude`, `codex`, `gemini`, and `opencode` CLIs accept the MCP configs `hm` writes (it installs them into a sandbox, so it needs the network), and `npm run test:e2e:live` is an opt-in suite that changes real installs.

The fuzzer (`node scripts/fuzz-remote.mjs --seed <N> --steps <M>`) checks every frame for torn or overflowing boxes, leaked escape codes, `undefined`/`NaN`, home paths, secrets, and out-of-range selections. On failure it shrinks the input to a minimal tape with ANSI and SVG snapshots; rerun it with `--replay <tape.json>`.

### Fleet contact sheet

`npm run qa:fleet` runs one navigation journey against several machines in lockstep and writes `index.html` (screens side by side, differing rows highlighted), `diff-report.md`, `diff-report.json`, `bundle.json`, and per-target `state.json`, `.ansi`, and `.svg` captures:

```bash
docker run -d --rm --name hm-fleet -v "$PWD:/hm:ro" node:24-alpine sleep 600
HM_MAC_TOKEN=<token> npm run qa:fleet -- --local \
  --docker linux=hm-fleet --docker-hm /hm/bin/hm.js \
  --url mac=https://<host>:<port> --token-env HM_MAC_TOKEN \
  --out fleet-new --baseline fleet-previous
```

`--local` and `--docker` use throwaway home directories. `--wsl` (Windows only) uses the distro's own home. `--url` attaches to a headless session you started with `hm remote spawn --http --full`, restores its size afterwards, and never quits it (it refuses a session with an open modal or filter, and stops if anyone else sends it input or types in it). Use a freshly spawned session running this version or later. The first target that captures a screen is the cross-target reference. Pass an earlier `--out` directory as `--baseline` to compare releases at the same `--viewport`; `--out` itself must be new or empty (on Windows, inside your user profile). A plain `http://` URL is accepted only for loopback unless you pass `--allow-insecure-http`. Captures are redacted, but read them before you share them. See `--help` for every option.

## Non-negotiable rules

1. **Zero runtime dependencies:** `package.json` `dependencies`, `optionalDependencies`, `peerDependencies`, and `bundledDependencies` must stay empty.
2. **RAM-safe WSL2:** Never wake stopped WSL2 distros during startup, routine scans, or tests.
3. **Security and zero secret leaks:** Use `shell: false` with explicit argument arrays, keep remote registry installs within the allowlisted grammar in `src/registry.js`, never print raw credential or auth files or OpenCode LSP env/args, and keep config writes atomic (`0600`).
4. **Pure TUI rendering:** `renderFrame()` in `src/tui/render.js` must do zero filesystem, network, or subprocess I/O during draw, use grapheme-safe helpers from `src/ansi.js`, respect `NO_COLOR` and `icons: 'ascii'`, and restore terminal state on exit and signals.
5. **Catalog entries (`catalog/registry.json`):** Every new entry must pass `validateRegistryPayload()` (`npm run lint`) matching the schema of existing entries of the same type: verified `githubRepo` and `homepage`, `skillRepo` (`owner/repo`) for installable skills, and allowlisted `install` / `installWin` commands (`npm`, `uv`, `cargo`, `winget`, `rustup`, `go`) for non-skill categories where applicable.
6. **No silent catch blocks:** An empty `catch` in `bin/` or `src/` must filter by error code (`isMissingPathError()` / `rethrowUnlessMissing()` in `src/fs-safe.js`) or carry a comment that says why the error is safe to ignore. `npm run lint` rejects a new one. Older files have a per-file allowance in `scripts/empty-catch-baseline.json`; lower an entry when you remove one, and never raise it.
7. **Keep AI agentic coding configs local-only:** Do not commit local AI coding instruction files, tool configs, or planning docs (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.claude/`, `.codex/`, `docs/superpowers/`, etc.).

## Pull request process

1. Create a focused branch off `main` and add isolated tests (`test/hm.test.js`, `test/unit-coverage.test.js`, `test/integration.test.js`, or `test/smoke.test.js`) with zero host `HOME`, `PATH`, network, or WSL side effects.
2. Run `npm run lint`, `npm run typecheck`, `npm run api:check`, `npm run man:check`, `npm run trust:check`, `npm run release:check`, and `npm run test:coverage` locally until all pass with zero failures. When TUI visuals or `package.json` version change, refresh screenshots and `docs/images/.screenshots-meta.json` with `node scripts/capture-screenshot.mjs`. Keep `docs/configuration.md` (`HM_*` env vars) and `docs/tui-guide.md` (TUI keybindings) in sync with code; `npm test` enforces both contracts.
3. Commit through the repository pre-commit hook (do not bypass with `--no-verify`).
4. Open a PR using the repository PR template and link any resolved issue with `Closes #<number>`.

See [CI and release pipeline](./docs/ci.md) for the checks a pull request must pass and how to troubleshoot them.

### Optional acceptance-criteria preflight

Run this from the repository root after staging a trusted change. Use the linked issue number.
Set `TYPESAFE_API_KEY` through your local secret manager to enable the external check.
With the repository hook installed, this command opens the normal Git commit editor after the preflight passes:

```sh
node scripts/ac-preflight-jev.mjs --issue 855 --commit
```

Omit `--commit` to check staged changes only. Use `--base origin/main` instead to check committed branch changes since the merge base.
Lint, typecheck, generated-file checks, and the full test suite (including docs-sync) run first. A failed local check stops the command.

Jev receives one redacted diff, the check summary, and the remaining unchecked items under **Acceptance Criteria**.
The preflight skips Jev when tracked files differ from the test scope, the diff exceeds 48 KiB, or the secret scan cannot clear the evidence.
A missing key, a five-second API timeout, or an invalid batch also lets the normal review proceed.
Only a score below 0.2 stops the commit. Check the named item in the linked issue.
The existing Gitleaks and frontier review hook still runs on commit.

The final JSON verdict identifies each item by its position among the unchecked criteria (`ac1`, `ac2`, …).
It records Jev's `noul` probability per item and `elapsedMs` and `tokens` once per batch.
For the baseline, sample 30–50 submissions and count those needing frontier review fixes or a Studio FIXPR loop for a missed criterion.
Record the average frontier tokens per such loop from the reviewer logs.
After rollout, label each block as a caught omission or a false rejection.
Track false rejections as a share of reviewed blocks (target below 5%).
Estimate net frontier savings as avoided loops times the baseline average, less frontier tokens spent on false-rejection rework.

## Security reports

Do **not** open public issues for security vulnerabilities. Follow [SECURITY.md](./SECURITY.md) to submit a private GitHub Security Advisory.
