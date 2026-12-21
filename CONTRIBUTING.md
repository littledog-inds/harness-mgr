# Contributing to Harness Manager (`hm`)

[README](./README.md) › Contributing

Thanks for helping improve Harness Manager. This repository follows a small set of engineering rules so `hm` stays fast, secure, and free of runtime dependencies across Windows, WSL2, Linux, and macOS.

**Audience:** Anyone sending a pull request.

## Prerequisites

- Node.js `>= 26.0.0` (ESM only, zero runtime `npm` dependencies)
- Git, Gitleaks, and a reviewer CLI on `PATH` for `.githooks/pre-commit` (`npm run setup:hooks`). Sign in to Codex (`codex`), Claude Code (`claude`), or Google Antigravity (`agy`).
- Optional external static-analysis tools on `PATH`: `oxlint` (`npm i -g oxlint`), `actionlint` and `zizmor` (`brew install actionlint zizmor`) for `npm run lint`, and TypeScript `tsc` (`npm i -g typescript`) for `npm run typecheck`

## Local setup

```bash
git clone https://github.com/littledog-inds/harness-mgr.git
cd harness-mgr
npm run setup:hooks      # enables .githooks/pre-commit (Gitleaks + adversarial review)
npm run lint             # syntax, ESM imports, empty catch blocks, Oxlint, package.json, registry, Gitleaks, CodeQL patterns, actionlint, zizmor
npm run typecheck        # optional checkJs static type verification via external tsc (jsconfig.typecheck.json)
npm test                 # runs all unit, integration, and CLI/PTY smoke suites
npm run test:coverage    # runs all suites with built-in Node coverage table and threshold check
npm run docs:generate    # regenerate types/api.d.ts, docs/api.md, docs/trust-index.md, and man/hm.1
npm run docs:check       # unified freshness & parity gate: api:check, trust:check, man:check, screenshots, config/narrative/CLI/man/doctor-fixer parity, and all doc contract tests
npm run man:check        # man/hm.1 matches the CLI metadata
npm run api:check        # types, docs/api.md, JSDoc {@link}/@see references, and docs/api.md links match the public API
npm run trust:check      # docs/trust-index.md matches the boundary annotations
npm run release:check    # pre-release version, changelog, link, pack, screenshot freshness, and narrative-doc count audit
```

### Choose a reviewer

The hook uses the review driver from `HEAD`. Set `HM_REVIEWER` for the hook or pass `--reviewer` to `npm run review`. The default (`auto`) starts with Codex and tries Claude Code once if Codex is missing or hits a quota or rate limit.

- Set `HM_REVIEWER=agy` to send the scoped diff to Antigravity. The default fallback is Claude Code (`claude-opus-5-5`), including when Antigravity needs a new sign-in.
- Set `HM_REVIEW_FALLBACK=agy` to use Antigravity if Codex or Claude Code is missing or hits a limit. Explicit `codex` only allows this fallback.
- Set `HM_REVIEW_FALLBACK=none` to keep the diff with one provider. The driver never retries the same provider as a fallback.

Try `npm run review -- --reviewer agy --effort high`. Antigravity uses `gemini-4-neon` unless you set `HM_REVIEW_AGY_MODEL`. Choose a model without an effort suffix so the hook can set the effort for each round. The `--model` flag overrides the primary model only. Antigravity reads the prompt and diff as one `stream-json` message from stdin in sandboxed plan mode with a 10-minute timeout. Manual runs default to `medium` effort. The hook uses the same effort for both attempts and refuses partial diffs over 262,144 characters for Claude Code and Antigravity.

Antigravity must exit successfully with a final `VERDICT: PASS` to pass the hook. A missing verdict, `VERDICT: FAIL`, `VERDICT: BLOCK`, or a P0, P1, or P2 finding blocks the commit. The hook does not resume Antigravity sessions or apply `CODEX_REVIEW_FAIL_OPEN=1` to Antigravity reviews.

### Pre-commit review rounds

The pre-commit review runs once at a time per worktree and HEAD, including across Windows and WSL on a shared checkout. A second `git commit` is blocked while it runs. A claim left by a killed hook clears itself on the next commit (after up to 15 seconds if its process cannot be checked). On Windows, force-killing the hook can leave subprocesses of the reviewer running; end them by hand. The round counter is still kept per user cache, so Windows and WSL count rounds separately.

If Codex or Claude leaves out the final `VERDICT:` line, a structured `Severity: CRITICAL` or `Severity: HIGH` marker in its report blocks the commit. Otherwise the hook resumes the same Codex or Claude session and asks only for the verdict line, as long as the staged snapshot has not changed. An unclear answer still blocks. Pre-commit Claude reviews keep their session on disk for this follow-up. Every reviewer call prints a `[codex-review] usage {...}` JSON line with token counts when available. Antigravity reports `available: false`.

From round 2 on, pre-commit re-reviews include concise prior-round context (redacted prior blocking findings and files changed since the previous round) so follow-up passes focus on verifying fixes and regressions in touched hunks. Reasoning effort starts at `low` for small diffs and scales automatically to `medium` or `high` for larger or security-sensitive diffs (and never drops back to `low` after `HM_REVIEW_RESET_ROUNDS=1`, unless overridden via `--effort` or `HM_REVIEW_EFFORT`). When `TYPESAFE_API_KEY` is set, Jev (`jev-1.14.0`) also compares a blocked round's HIGH findings with earlier rounds' findings. If Jev scores a finding as the same defect as an earlier one (Noul 0.8 or higher), the hook stops the loop and refuses the next commit until a maintainer resets it with `HM_REVIEW_RESET_ROUNDS=1`. The check only adds a stop: it never passes or softens a review, and a missing key, a 10-second timeout, or an API error leaves the normal round loop unchanged. The round state keeps redacted one-line summaries of each round's HIGH findings (secrets, home paths, and the host name removed) and sends them to `api.typesafe.ai`; those summaries still name repository files and describe the code. Set `HM_REVIEW_REPEAT_CHECK=0` to turn the check off. You can also opt into shadow-mode Jev finding triage with `HM_REVIEW_TRIAGE=shadow` (disabled by default when unset or `TYPESAFE_API_KEY` is absent): it classifies each redacted finding summary into bounded categories (`actionable_bug`, `style_or_nit`, `design_tradeoff`, `duplicate`, `needs_code_check`) plus same-round duplicate pairs and appends JSONL telemetry to `<cache>/harness-mgr/hm-review-rounds/<repo>/triage-shadow.jsonl` without altering exit code, `VERDICT`, or `CRITICAL`/`HIGH` gating.

Run focused test suites directly when iterating:

- `npm run test:unit`, `npm run test:integration`, and `npm run test:smoke` run the core suites.
- `npm run test:cli:matrix` checks every documented command and flag against its help output and docs.
- `npm run test:smoke:remote` drives the TUI through `hm remote` in a sandbox; `npm run test:fuzz:remote` sends 200 seeded random keys, clicks, and resizes to a sandboxed TUI.
- `npm run test:e2e:mcp` exercises `hm mcp-server` over stdio in a sandbox, and `npm run test:e2e:lifecycle` installs and uninstalls an MCP server, a skill, and a utility in a sandbox.
- `npm run test:fuzz-monkey:lifecycle` runs a seeded random walk across install, fault injection, doctor, fix, uninstall, backup, and restore with fake package managers.
- `npm run test:fuzz-monkey:downlevel` seeds outdated harnesses and ecosystem items and verifies that random `hm update` walks upgrade them.
- `npm run test:e2e:upstream` installs the real `claude`, `codex`, `gemini`, and `opencode` CLIs into a sandbox (needs network) and verifies they accept the MCP configs `hm` writes.
- `npm run test:e2e:live` is an opt-in suite that modifies real installs.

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

`--local` and `--docker` use throwaway home directories. `--wsl` (Windows only) uses the distro's own home. `--url` attaches to a headless session you started with `hm remote spawn --http --full`, restores its size afterward, and never quits it (it refuses a session with an open modal or filter, and stops if anyone else sends it input or types in it). Use a freshly spawned session running this version or later. The first target that captures a screen is the cross-target reference. Pass an earlier `--out` directory as `--baseline` to compare releases at the same `--viewport`; `--out` itself must be new or empty (on Windows, inside your user profile). The runner accepts a plain `http://` URL only for loopback unless you pass `--allow-insecure-http`. It redacts captures, but read them before sharing. See `--help` for every option.

For TUI changes, follow the [TUI style guide](./docs/tui-style-guide.md) and run `npm run ux:check`.

## Non-negotiable rules

1. **Zero runtime dependencies:** `package.json` `dependencies`, `optionalDependencies`, `peerDependencies`, and `bundledDependencies` must stay empty.
2. **RAM-safe WSL2:** Never wake stopped WSL2 distros during startup, routine scans, or tests.
3. **Security and zero secret leaks:** Use `shell: false` with explicit argument arrays, keep remote registry installs within the allowlisted grammar in `src/registry.js`, never print raw credential or auth files or OpenCode LSP env/args, and keep config writes atomic (`0600`).
4. **Pure TUI rendering:** `renderFrame()` in `src/tui/render.js` must do zero filesystem, network, or subprocess I/O during draw, use grapheme-safe helpers from `src/ansi.js`, respect `NO_COLOR` and `icons: 'ascii'`, and restore terminal state on exit and signals.
5. **Catalog entries** belong in [harness-mgr-data](https://github.com/littledog-inds/harness-mgr-data). Every new entry must pass `validateRegistryPayload()` (`npm run lint`) matching the schema of existing entries of the same type: verified `githubRepo` and `homepage`, `skillRepo` (`owner/repo`) for installable skills, and allowlisted `install` / `installWin` commands (`npm`, `uv`, `cargo`, `winget`, `rustup`, `go`) for non-skill categories where applicable.
6. **No silent catch blocks:** An empty `catch` in `bin/` or `src/` must filter by error code (`isMissingPathError()` / `rethrowUnlessMissing()` in `src/fs-safe.js`) or carry a comment that says why the error is safe to ignore. `npm run lint` rejects a new one. Older files have a per-file allowance in `scripts/empty-catch-baseline.json`; lower an entry when you remove one, and never raise it.
7. **Doctor rule quality & 180-day review cadence:** Every Doctor rule must register guidance provenance with a `verifiedAt` date (`src/doctor-guidance.js`), ship true-positive and false-positive cross-OS fixtures (`test/doctor/doctor-rule-quality.test.js`), keep `getItemFixTier()` consistent with `planDoctorFixes()` across `win32`/`darwin`/`linux`, and uphold Tier 1 `safe-auto` safety invariants (no platform-skipped `safe-auto`, no deletion of git-tracked files/symlinks or live logs, no unconfirmed package installers). Whenever an existing Doctor fixer's behavior is revised or retracted, increment `DOCTOR_RULE_VERSIONS` (`src/doctor/fix-ledger.js`) and register superseded behavior in `SUPERSEDED_DOCTOR_FIXES` (`src/doctor/fix-audit.js`) so `hm doctor --audit-fixes` can flag prior fixes and offer 1-step backup rollback. Stale `verifiedAt` entries (>180 days) are surfaced by `npm run qa:upstream-drift` and `npm run release:check`.
8. **Keep AI agentic coding configs local-only:** Do not commit local AI coding instruction files, tool configs, or planning docs (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.claude/`, `.codex/`, `docs/superpowers/`, etc.).

## Where to change knowledge data

Edit [`knowledge.json` in littledog-inds/harness-mgr-data](https://github.com/littledog-inds/harness-mgr-data/blob/main/knowledge.json) for these changes.

- Harness install and upgrade overrides, package names and known broken versions.
- Desktop executable paths, MSIX package names and family names, macOS app names and bundle IDs, and process names.
- Doctor advisories, auth and provider environment variables, limits and deprecated config keys.
- Deprecations and runtime requirements.

`harness-mgr` owns the engine, schema, capabilities and bundled offline fallback. Never hardcode these data updates in `src/` or edit `catalog/knowledge.json` by hand. If a field needs new engine support, add the validator and consumer here first. Gate the data by version or capability in the data repository.

### Refresh the offline fallback

1. Run `node scripts/sync-knowledge-snapshot.mjs --dry-run` to preview changes.
2. Before the first pin, run `node scripts/sync-knowledge-snapshot.mjs` to update the fallback. Manual catalog and full refreshes also run this command. Once `catalog/manifest.json` exists, refresh jobs only check the pin. Use `npm run data:snapshot` to update the complete snapshot.
3. Run `node scripts/sync-knowledge-snapshot.mjs --check` to fail on drift without a write. Both preview and check need network access.

`npm run release:check` checks the bundled schema and version compatibility. Online, it checks the published bytes at the pinned commit and fails on drift. Before the first pin, it checks `main`. With `HM_OFFLINE=1` or an unreachable network, it warns that freshness is unknown.

## Labels and release notes

Issues use the universal `littledog-inds` label taxonomy from [`littledog-inds/.github`](https://github.com/littledog-inds/.github):

- `type:*`: one of `type: bug`, `type: feature`, `type: perf`, `type: tooling`, `type: docs`, or `type: chore`
- `area:*`: optional module label (`area: cli`, `area: tui`, `area: scanner`, `area: ecosystem`, `area: installer`, `area: windows`, `area: wsl`, `area: macos`)
- `priority:*`: one of `priority: P0` through `priority: P3`
- `effort:*`: one of `effort: S`, `effort: M`, `effort: L`, or `effort: XL`
- `status:*` and `triage: needed`: workflow-managed state on open issues; `triage.yml` removes `triage: needed` once priority, effort, and milestone are set
- `outcome:*`: applied on close (`outcome: shipped`, `outcome: wontfix`, `outcome: duplicate`, `outcome: negative result`)

Link every pull request to a same-repo issue with `Closes #<number>` (`Fixes` and `Resolves` also work). `pr-milestone-sync.yml` copies the milestone and category labels (`type:*`, `area:*`, `priority:*`, `accessibility`) from linked issues onto same-repo PRs without overwriting manual milestone, `type:*`, or `priority:*` choices and without copying issue lifecycle labels (`triage: needed`, `status:*`, `outcome:*`, `effort:*`, `owner request`). GitHub's release-notes generator (`.github/release.yml`) uses those PR labels to group merged PRs into sections instead of placing them under Other Changes.

## Pull request process

1. Create a focused branch off `main` and add isolated tests (`test/unit/hm.test.js`, `test/unit/unit-coverage.test.js`, `test/integration/integration.test.js`, or `test/integration/smoke.test.js`) with zero host `HOME`, `PATH`, network, or WSL side effects.
2. Run `npm run lint`, `npm run typecheck`, `npm run docs:check`, `npm run release:check`, and `npm run test:coverage` locally until all pass with zero failures. Run `npm run docs:generate` to deterministically regenerate `types/api.d.ts`, `docs/api.md`, `docs/trust-index.md`, and `man/hm.1` after API, boundary, or CLI metadata changes. When TUI visuals or `package.json` version change, refresh screenshots and `docs/images/.screenshots-meta.json` with `node scripts/capture-screenshot.mjs`. Keep `docs/configuration.md` (`HM_*` env vars), `docs/cli-reference.md` (CLI flags, exit codes, and Doctor `--fix` tiers), and `docs/tui-guide.md` (TUI keybindings) in sync with code; `npm run docs:check` enforces every contract.
3. Commit through the repository pre-commit hook (do not bypass with `--no-verify`).
4. Open a PR using the repository PR template and link each resolved issue with `Closes #<number>` so milestone and category labels sync automatically (see [Labels and release notes](#labels-and-release-notes)).

See [CI and release pipeline](./docs/ci.md) for the checks a pull request must pass and how to troubleshoot them.

### Release pull requests

Only refresh the offline snapshots for a release. Discover uses `https://raw.githubusercontent.com/littledog-inds/harness-mgr-data/main/registry.json`. The `--offline` option keeps the local cache and bundled fallback available.

1. Run `npm run release:prepare` on the release branch. It runs `npm run data:snapshot` before `npm run release:check`.
2. For a specific commit, use `npm run data:snapshot -- --ref <full-sha>` instead. Run `npm run release:check` after the sync.
3. Review and commit `catalog/` and `feeds/` together. Do not edit the bundled files by hand.

The script checks each SHA-256 digest and schema before it writes files. The release workflow checks the pinned commit in `catalog/manifest.json` before it packs the six artifacts. Reruns never select a newer commit.


For v3.0.0, run `npm run ux:check` and `npm run test:prepublish -- --check npm-pack` locally after the checks above. The package check installs the tarball in a temporary directory.

Run the full `npm run test:prepublish` suite only on disposable CI runners. Its cleanup can remove local Homebrew taps, and the Windows installer can leave a temporary directory in the user PATH.

After the PR merges, follow the [pre-tag checks](./docs/ci.md#before-you-tag) on `main`. Keep the release untagged until both workflows pass on the same commit.

### Optional acceptance-criteria preflight

Run this from the repository root after staging a trusted change, passing the linked issue number. Set `TYPESAFE_API_KEY` through your local secret manager to enable the external check. With the repository hook installed, this command opens the normal Git commit editor after the preflight passes:

```sh
node scripts/ac-preflight-jev.mjs --issue 855 --commit
```

Omit `--commit` to check staged changes (automatically falling back to `origin/main...HEAD`, or `main...HEAD` when `origin/main` is absent, if nothing is staged), or pass `--base origin/main` to check committed branch changes since the merge base. With `--commit`, the preflight remains strictly staged-only. Lint, typecheck, generated-file checks, and the full test suite (including docs-sync) run first; any local failure stops the command.

Jev receives one redacted diff, the check summary, and the remaining unchecked items under **Acceptance Criteria**. The preflight skips Jev when tracked files differ from the test scope, the diff exceeds 48 KiB, or the secret scan cannot clear the evidence. A missing key, a five-second API timeout, or an invalid batch also lets the normal review proceed. Only a score below 0.2 stops the commit and names the unchecked item in the linked issue; the Gitleaks and frontier review hook still runs on commit.

The JSON verdict identifies each item by its position among unchecked criteria (`ac1`, `ac2`, ...) and records Jev's `noul` probability per item plus `elapsedMs` and `tokens` once per batch. To measure rollout effectiveness, sample 30 to 50 baseline submissions, count how many needed frontier review rework or a FIXPR loop for a missed criterion, and record the average frontier tokens per loop from reviewer logs. After rollout, label each block as a caught omission or a false rejection (target below 5%), and estimate net frontier savings as avoided loops times the baseline average minus frontier tokens spent on false-rejection rework.

## Security reports

Do **not** open public issues for security vulnerabilities. Follow [SECURITY.md](./SECURITY.md) to submit a private GitHub Security Advisory.
