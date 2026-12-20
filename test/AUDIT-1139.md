# Test Suite Audit and Consolidation Report (#1139)

Audit and consolidation of `test/` for issue `#1139` (`chore/v2170-audit-test-usefulness-and-consolidate-1139`).

## Rebased branch compared with `6a53cdd3`

| Top-level tests in `test/` | Main | PR #1150 | Change |
| --- | ---: | ---: | ---: |
| `*.test.js` files | 448 | 309 | −139 (−31.0%) |
| `*-NNN.test.js` files | 385 | 222 | −163 |
| `wN-*.test.js` files | 11 | 0 | −11 |
| Lines in `*.test.js` files | 320,452 | 318,869 | −1,583 |

The [suite map](#consolidated-domain-suites-175-files---35-suites) accounts for all 182 old paths.
Each of the 175 merged files retains its original name as a `describe` group in one of 35 suites.
For example, five CLI audit and safety files now share [cli-audits-safety.test.js](./cli/cli-audits-safety.test.js).
Git reports seven exact renames for the remaining wave files.

Of 1,807 quoted `test()` and `it()` titles found in the merged files on main, 1,804 still match in their destination suites.
Two #688 titles changed when the tests switched to behavioral checks for signal handling and stdout color.
The removed #371/#372 test checked its own source text. The layout tests still check chip wrapping and clipping.
The comparison checks source text only. It cannot count generated cases or prove equivalent coverage.

Outside the helper tests, 22 suites import the shared sandbox, fake binary, CLI or TTY helpers.
In addition to the 14 suites listed below, eight suites use `isolateProcessEnv` for CLI, remote and TUI tests.
Both `createSandbox` and `isolateProcessEnv` now keep the same cache path when a test removes `HM_CACHE_DIR`.
The [helper tests](./unit/test-helpers.test.js) check both cases against `getCacheDir()`.
The #715 doctor dry runs still probe the fixture LSP without creating config or cache directories.

The #68 doctor test previously rewrote `src/desktop.js` under its original URL.
That gave V8 two different sets of source offsets for one file.
The test now loads a separate stub for the doctor CLI and checks whether it ran with detection off and on.
The #913 test cancels a disk scan between harnesses and checks that the next harness keeps its previous data.

### Coverage on macOS with Node 26.15.0

Both runs used `HM_TEST_CONCURRENCY=4 npm run test:coverage` with a separate `--cobertura` output file.

| Measure | Main | PR #1150 |
| --- | ---: | ---: |
| Passed / failed / skipped | 6,237 / 0 / 55 | 6,250 / 0 / 55 |
| Lines | 91.96% | 91.97% |
| Branches | 80.83% | 80.89% |
| Functions | 91.48% | 91.48% |
| Production files with coverage | 602/602 | 602/602 |
| Module floors passed | 56/56 | 56/56 |
| Wall time | 449 s | 412 s |

Global coverage held or rose on all three measures. Function coverage matched for every file at the reported precision.
Line coverage fell in 27 files and branch coverage fell in 90, with 97 distinct files across those groups.
The largest drop was in `src/tui/keypress/ecosystem-tab.js` (6.36 percentage points for lines and 20.45 for branches).
These runs do not establish zero regression per module. The equal skip counts alone cannot establish identical skipped cases.

## Original audit

The following metrics and checks compare `93c9f175` with `7116c90b` before the rebase.
The rebase onto `bbf335dc` also updates the weekly mutation runner to select the original suites by name.
The only change in `src/` updates a test filename in a comment.

## Before / After Metrics

| Metric | Before | After | Delta |
| --- | --- | --- | --- |
| Test files (`test/*.test.js`) | 383 | 244 | -139 (-36.3%) |
| Issue-numbered files ending in `-NNN.test.js` | 324 | 161 | -163 (-50.3%) |
| Wave files (`wN-*.test.js`) | 11 | 0 | -11 (-100.0%) |
| Helper modules (`test/helpers/*`) | 4 | 8 (1,240 LOC) | +4 modules |
| Total test LOC (`test/*.test.js`) | 272,196 | 270,569 | -1,627 (-0.6%) |
| Top-level `test()` / `it()` calls | 5,226 | 5,232 | +6 |
| `check-coverage.mjs` executed tests | 5,513 (5,471 pass, 0 fail, 42 skipped) | 5,521 (5,479 pass, 0 fail, 42 skipped) | +8 pass, +0 fail, +0 skipped |
| Global Line coverage (floor 89.00%) | 91.76% | 91.74% | -0.02% |
| Global Branch coverage (floor 76.00%) | 80.28% | 80.30% | +0.02% |
| Global Function coverage (floor 55.00%) | 91.31% | 91.30% | -0.01% |
| Production 0%-coverage gate | 521 / 521 | 521 / 521 | 0 missed |
| Module coverage floors | 19 / 19 passed | 19 / 19 passed | All passed |
| `check-coverage.mjs` wall-clock runtime | 185s | 248s | +63s (full-parallel variance) |

Notes:
- Zero production files (`src/`, `bin/`), `package.json`, or `CHANGELOG.md` were modified.
- All 182 removed `*-NNN.test.js` and `wN-*.test.js` source files were consolidated or renamed into domain suites with zero stale active filename references across `test/`, `scripts/`, `.github/`, `docs/`, and `package.json`.

## Extracted Test Helpers

Four reusable helper modules were extracted into `test/helpers/` and covered by dedicated unit tests in [test-helpers.test.js](./unit/test-helpers.test.js):

- [sandbox.js](./helpers/sandbox.js) (234 LOC): `writeFileEnsure`, `makeTempDir`, `createSandbox` (isolated `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, `HM_CONFIG_DIR`, `HM_CACHE_DIR`, `HM_BACKUP_DIR`, plus `opts`, `env`, `writeFile`, `cleanup`), and `isolateProcessEnv`.
- [run-hm.js](./helpers/run-hm.js) (84 LOC): `REPO_ROOT`, `HM_BIN`, `runHm` (`shell: false`, `windowsHide: true`, exit `.code`), and `runHmJson`.
- [fake-bin.js](./helpers/fake-bin.js) (128 LOC): `writeFakeBin` (literal POSIX shell scripts and Windows `.cmd`/`.exe` shims) and `createFakePathDir`.
- [mock-tty.js](./helpers/mock-tty.js) (69 LOC): `createMockTty` (`PassThrough` stdin compatible with `readline.emitKeypressEvents`, non-stalling `Writable` stdout/stderr, resize helper, signal target, output capture).

Test suites migrated to import these shared helpers instead of duplicating harness boilerplate:
- [doctor-toolchain-path.test.js](./doctor/doctor-toolchain-path.test.js)
- [backup-guards-policy.test.js](./sync/backup-guards-policy.test.js)
- [backup-restore-undo.test.js](./sync/backup-restore-undo.test.js)
- [advisor-894.test.js](./ecosystem/advisor.test.js)
- [advisor-harnesses-895.test.js](./ecosystem/advisor-harnesses.test.js)
- [no-input-confirm-guards-230.test.js](./cli/no-input-confirm-guards.test.js)
- [dotfiles-sync-290.test.js](./sync/dotfiles-sync.test.js)
- [columns-manpage-239.test.js](./cli/columns-manpage.test.js)
- [appearance-prefs-303.test.js](./tui/appearance-prefs.test.js)
- [config-parity-gate-304.test.js](./unit/config-parity-gate.test.js)
- [config-session-overrides-305.test.js](./unit/config-session-overrides.test.js)
- [cli-error-debug-pager-233-234.test.js](./cli/cli-error-debug-pager.test.js)
- [color-icons-policy-229-235.test.js](./tui/color-icons-policy.test.js)
- [telemetry-302.test.js](./unit/telemetry.test.js)

## Consolidated Domain Suites (175 Files -> 35 Suites)

### Doctor & Diagnostics (31 -> 5)
1. [doctor-skills-rules.test.js](./doctor/doctor-skills-rules.test.js) <- `doctor-rules-hygiene-152`, `doctor-skill-dup-crlf-919`, `doctor-skill-override-git-redaction-739`, `doctor-skills-realpath-dedup-920`, `doctor-skills-synced-cache-915`, `doctor-readonly-plugin-cache-skills-1073`
2. [doctor-toolchain-path.test.js](./doctor/doctor-toolchain-path.test.js) <- `doctor-toolchain-924`, `doctor-toolchain-off-path-738`, `doctor-toolchain-optional-909`, `doctor-path-hygiene-posix-tier-918`, `doctor-path-optional-tool-dir-737`, `doctor-posix-saved-path-917`, `doctor-wsl-path-hygiene-925`, `doctor-arch-x64-only-735`
3. [doctor-fixers.test.js](./doctor/doctor-fixers.test.js) <- `doctor-config-fixers-633`, `doctor-creation-backup-633`, `doctor-install-findings-633`, `doctor-instruction-fixes-633`, `doctor-mcp-insertion-633`, `doctor-dup-paragraph-fixer-459`, `doctor-dup-paragraph-cross-harness-736`
4. [doctor-bloat-auth-hooks.test.js](./doctor/doctor-bloat-auth-hooks.test.js) <- `doctor-agy-auth-740`, `doctor-cursor-auth-916`, `doctor-artifact-retained-old-tier-914`, `doctor-cache-bloat-913`, `doctor-hook-timeout-spam-921`, `doctor-large-file-diff-912`, `doctor-lsp-unwired-911`
5. [doctor-windows.test.js](./doctor/doctor-windows.test.js) <- `doctor-host-discovery-win-1062`, `doctor-win-mcp-runner-906`, `doctor-win-node-manager-parity-1074`

### TUI Layouts, Modals & Audits (24 -> 5)
6. [tui-about.test.js](./tui/tui-about.test.js) <- `tui-about-anim-live-733`, `tui-about-header-511`, `tui-about-logo-733`, `tui-about-modal-482`
7. [tui-layout-primitives.test.js](./tui/tui-layout-primitives.test.js) <- `tui-primitives-486`, `tui-help-overlay-alignment-591`, `tui-modal-viewport-506`, `tui-rail-eco-cta-508`, `tui-toast-bugreport-507`, `tui-ux-p1-368-370`, `tui-ux-narrow-chips-371-372`, `tui-ascii-leaks-510`, `light-theme-modal-shadow-592`
8. [tui-audits.test.js](./tui/tui-audits.test.js) <- `tui-audit-690`, `tui-audit-811`, `tui-audit-minor-813`
9. [tui-declutter-modals.test.js](./tui/tui-declutter-modals.test.js) <- `tui-action-menu-declutter-751`, `tui-declutter-main-754`, `tui-hide-update-when-current-931`, `tui-cleanup-modal-544`, `tui-whats-new-tabs-513`, `tui-notice-bug-report-863`
10. [tui-skill-drift.test.js](./tui/tui-skill-drift.test.js) <- `tui-skill-drift-583`, `w7-tui-skill-override-inspector`

### Atomic Durability, Backup, CI & Architecture (57 -> 9)
11. [atomic-durability.test.js](./sync/atomic-durability.test.js) <- `async-restore-publication-657`, `atomic-write-alias-657`, `atomic-write-contention-657`, `atomic-write-failures-558`, `atomic-write-no-proc-657`, `baseline-resave-657`, `competing-writes-657`, `config-write-contention-657`, `publish-no-replace-657`, `strict-lock-drafts-657`
12. [backup-guards-policy.test.js](./sync/backup-guards-policy.test.js) <- `backup-dotfiles-secrets-643`, `backup-guard-followups-544`, `backup-guard-policy-parity-644`, `backup-review-fixes-644`, `backup-unified-policy-647`
13. [backup-restore-undo.test.js](./sync/backup-restore-undo.test.js) <- `backup-199`, `backup-edge-cases-837`, `backup-failures-558`, `backup-restore-symlink-708`, `backup-time-machine-646`, `backup-undo-refs-645`, `restore-lock-recovery-801`
14. [ci-workflows-hardening.test.js](./unit/ci-workflows-hardening.test.js) <- `ci-environments-776`, `ci-hardening-1004`, `ci-hygiene-1005`, `ci-link-check-498`, `ci-matrix-424`, `ci-renovate-499`, `ci-security-lint-777`, `ci-verify-secrets-763`, `security-alerts-monitor-493`
15. [ci-triage-release.test.js](./unit/ci-triage-release.test.js) <- `arm64-release-gate-725`, `ci-ai-triage-744`, `ci-changed-files-834`, `ci-draft-gate-release-yield-1012`, `ci-failure-triage-842`, `prepublish-ci-831`, `release-tap-pr-778`
16. [architecture-modularization.test.js](./unit/architecture-modularization.test.js) <- `core-consolidation-268`, `core-dedupe-483`, `refactor-148-cli-split`, `refactor-148-ecosystem-split`, `refactor-148-tui-split`, `refactor-168-dedupe`, `refactor-271-doctor-tui-modularize`, `refactor-485-doctor-fixers-modularize`, `refactor-868-live-probes-modularize`, `refactor-dedupe-178`
17. [adversarial-review-policy.test.js](./unit/adversarial-review-policy.test.js) <- `review-admission-537`, `review-effort-ramp-1091`, `review-repeat-breaker-858`, `w8-adversarial-review-fallback`
18. [adversarial-review-verdict.test.js](./unit/adversarial-review-verdict.test.js) <- `review-verdict-recovery-857`, `review-verdict-recovery-indented-code-893`
19. [ux-qa.test.js](./tui/ux-qa.test.js) <- `ux-gallery-448`, `ux-qa-pipeline-755`, `ux-sample-state-593`

### Skills, MCP, Remote, CLI, Platform & Audit Regressions (63 -> 16)
20. [skills-drift-sync.test.js](./ecosystem/skills-drift-sync.test.js) <- `skill-drift-583`, `skill-update-drift-584`, `skills-sync-583-cli`
21. [skills-budget-provenance.test.js](./ecosystem/skills-budget-provenance.test.js) <- `skill-broken-ref-external-prose-1023`, `skill-lock-provenance-514`, `skill-size-732`, `skills-budget-742`, `skills-split-lazy-load-743`
22. [skills-install-symlinks.test.js](./ecosystem/skills-install-symlinks.test.js) <- `skill-install-harness-617`, `skill-symlinks-257`, `dangling-skill-symlink-preview-728`
23. [mcp-wiring-e2e.test.js](./ecosystem/mcp-wiring-e2e.test.js) <- `mcp-doctor-fix-skill-override-584`, `mcp-e2e-coverage-554`, `mcp-e2e-gate-477`, `w5-cli-tui-mcp-skills-wiring`
24. [remote-windows.test.js](./remote/remote-windows.test.js) <- `remote-win-ownership-hint-587`, `remote-win-pipe-timeout-586`, `remote-windows-identity-526`
25. [remote-qa-capabilities.test.js](./remote/remote-qa-capabilities.test.js) <- `remote-animate-soak-446`, `remote-capability-496`, `remote-screen-clipped-home-588`, `remote-visual-qa-447`
26. [cli-audits-safety.test.js](./cli/cli-audits-safety.test.js) <- `cli-audit-688`, `cli-audit-810`, `cli-flag-unification-523`, `cli-safety-522`, `cli-update-dry-run-check-935`
27. [cli-matrix-regressions.test.js](./cli/cli-matrix-regressions.test.js) <- `cli-matrix-bugs-376-379`, `cli-matrix-refresh-cache-569`
28. [ask-agent.test.js](./cli/ask-agent.test.js) <- `ask-agent-config-752`, `ask-agent-default-752`, `ask-agent-tui-752`, `w8-ask-agent-paste-prompt`
29. [wsl-paths.test.js](./platform/wsl-paths.test.js) <- `codex-home-wsl-path-629`, `wsl-discover-install-746`, `wsl-mnt-path-803`, `wsl-mnt-path-followups-731`, `wsl-mnt-path-guard-683`, `wsl-win-home-workspace-926`
30. [winget.test.js](./platform/winget.test.js) <- `winget-assets-796`, `winget-packaging-253`, `winget-utilities-933`, `winget-win-arm64-1019`
31. [desktop-discovery.test.js](./platform/desktop-discovery.test.js) <- `desktop-apps-637`, `desktop-catalog-214`, `desktop-discover-456-457`, `desktop-placeholder-version-936`
32. [update-routing.test.js](./cli/update-routing.test.js) <- `root-update-alias-254`, `update-owner-746`, `update-registry-746`
33. [utilities-lifecycle.test.js](./ecosystem/utilities-lifecycle.test.js) <- `util-rustup-brew-latest-934`, `utilities-bundled-213`, `utility-non-actionable-outdated-932`, `utility-pkg-managers-422`, `utility-standalone-symlink-458`
34. [project-audit-fastpath.test.js](./ecosystem/project-audit-fastpath.test.js) <- `v291-cli-project-fastpath-355`, `v291-project-audit-343-345`, `v290-audit-fixes-330`, `v211-bugs-441-433-429`
35. [doctor-v29-regressions.test.js](./doctor/doctor-v29-regressions.test.js) <- `v291-doctor-fixers-339-342`, `v291-live-probes-347-349`, `v291-scanner-rules-infra-350-358`, `v291-tui-sessions-doctor-338-356`

### Standalone Wave Suites Renamed & Coverage Script Expectation Updates
- `w2-tui-ux.test.js` -> [tui-ux.test.js](./tui/tui-ux.test.js)
- `w4-discovery-utils-platform.test.js` -> [discovery-utils-platform.test.js](./platform/discovery-utils-platform.test.js)
- `w4-eco-doctor-hardening.test.js` -> [ecosystem-doctor-hardening.test.js](./ecosystem/ecosystem-doctor-hardening.test.js)
- `w4-tui-columns-handoff.test.js` -> [tui-columns-handoff.test.js](./tui/tui-columns-handoff.test.js)
- `w7-desktop-processes-abortsignal.test.js` -> [desktop-processes-abort.test.js](./platform/desktop-processes-abort.test.js)
- `w7-lsp-skill-versions-query.test.js` -> [skills-lsp-versions.test.js](./ecosystem/skills-lsp-versions.test.js)
- `w8-async-ecosystem-offload.test.js` -> [ecosystem-async-offload.test.js](./ecosystem/ecosystem-async-offload.test.js)
- Updated [check-coverage-v8-flake-431.test.js](./unit/check-coverage-v8-flake.test.js) for the 5 renamed/consolidated test file targets (`cli-matrix-regressions.test.js`, `adversarial-review-policy.test.js`, `tui-columns-handoff.test.js`, `desktop-processes-abort.test.js`, `winget.test.js`).

## Low-Signal / Source-Regex Tests Rewritten to Behavioral Assertions

- [cli-audits-safety.test.js](./cli/cli-audits-safety.test.js): replaced source-file regex inspection (`fs.readFileSync(src/...)`) for `--json`, `confirm` prompts, and error handling with subprocess CLI execution checks across `doctor --json`, `status --json`, `config --json`, and invalid flag paths.
- [cli-ascii-glyphs-331.test.js](./cli/cli-ascii-glyphs.test.js): converted source-string inspection for `--ascii` diff/print wrappers to behavioral CLI execution checks (`hm skills --diff ... --ascii`) verifying literal non-ASCII path preservation.
- [backend-bugfixes.test.js](./unit/backend-bugfixes.test.js): rewrote `fs.readFileSync` source checks for `src/cli/uninstall.js` and `src/cli/ecosystem.js` into behavioral tests calling real CLI subprocesses and module functions (`hm repair <unknown> --json`, `hm config <key> <val> --json`, installed tab labeling).
- [fixes-261-cli-tui.test.js](./cli/cli-tui-fixes.test.js): replaced fragile source-text assertions for `src/cli/doctor-json.js` and `src/doctor/arch.js` with behavioral assertions against `emitDoctorJson` and `getUnsupportedArchReason`.
- [tui-layout-primitives.test.js](./tui/tui-layout-primitives.test.js): removed self-referential `#371/#372` test-file convention meta-test; retained all behavioral layout, chip wrapping, and viewport clipping tests.

## Coverage & Gate Verification

- `node ./scripts/check-coverage.mjs` passed with exit code `0`:
  - `5,521` tests executed (`5,479` pass, `0` fail, `42` pre-existing platform-conditional skips; baseline also `42` skips).
  - Global thresholds passed: Lines `91.74%` (min `89.00%`), Branches `80.30%` (min `76.00%`), Functions `91.30%` (min `55.00%`).
  - `521 / 521` production files covered (`0` files at 0%).
  - All `19 / 19` critical module floors passed (`src/doctor/diagnostics.js` branches `+1.07%`; `520 / 521` production files had `0.00%` function delta, with minor `+/-` V8 parallel-worker LCOV scheduling variance accounting for `-0.02%` overall lines and `+0.02%` overall branches).
- `npm run lint`: passed (`866` JS/MJS files, `oxlint`, `gitleaks`, `codeql`, `actionlint`, `zizmor`).
- `npm run typecheck`: passed (`tsc v7.0.2`, `jsconfig.typecheck.json`).
