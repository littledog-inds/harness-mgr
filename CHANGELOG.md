# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [3.0.0] - 2026-12-20

Harness Manager now warns you about known problems before an update and can refresh its checks between releases.

### v3.0.0 Breaking Changes

> [!IMPORTANT]
> Upgrade to Node.js 26 (Active LTS) or newer before you update `hm`. The minimum is `>=26.0.0` for every install method, including WinGet (#1399) (#1326).

- Replace `hm self-update` and `hm selfupdate` with `hm update`. Use `hm update --all` to update your tools (#1182).
- Use `hm -V` or `hm --version` to print the version. Lowercase `-v` now means `--verbose` (#1184).
- Use `-o` or `--output` for file output. Use `-` for a standard stream and `./-` for a file named `-` (#1184).
- Replace `hm fix` with `hm repair <id>` and `hm sync` with `hm refresh`. Use `hm update` for `hm upgrade` and `hm bug-report` for `hm diagnostics` (#1184).
- Give `hm repair` an ID or `--all`, even for previews. Replace `--limit 0` with `--limit all` and `hm launch --session` with `hm launch --new-session` (#1184).
- For contributors, the parsers now live in `src/parsers/*`. Backup exports, locks and file handles use `DisposableStack` for cleanup (#1183) (#1374).

### Highlights

- Run `hm data status` to check the knowledge pack version and active rule counts. Run `hm data sync --force` to check for new rules now (#1402).
- Discover and Installed show retirement dates and replacement tools. Doctor checks for deprecated settings and missing environment variables (#1411).

### Added

- Set an HTTPS mirror for the knowledge pack in Preferences or with `HM_KNOWLEDGE_URL`. Online TUI refreshes check for updates in the background (#1402).
- Use `hm doctor fix`, `hm log clear`, `hm wsl stop <distro>` and `hm wsl shutdown` in place of the old flag forms (#1184).

### Changed

- The CLI rejects conflicting flags with exit code 2. Use `--format` to choose a format that the command supports (#1184).
- Before an update starts, `hm` checks the install command, target version and warnings again. Custom installers keep precedence (#1411).
- If a local time occurs twice, `hm backup restore` offers two `before:` references with UTC offsets. It rejects times that never occurred (#1372).

### Fixed

- Windows on ARM64 now detects Claude Desktop when the Microsoft Store lists multiple package architectures (#1392).
- Goose installs on macOS, Linux and WSL skip interactive setup and PATH prompts (#1390).

### Security

- `hm remote spawn` hides the token by default. Use `--token-file <path>` to save it or `--show-token` to print it (#1184).
- Compare respects read-only mode for apply and export. Windows limits named pipe clients to identification (#1412).
- Live probes check LSP runner arguments and skip credentialed MCP requests over plain HTTP outside the loopback interface (#1412).
- Reports redact more TOML and YAML secrets and withhold malformed JSON. The knowledge cache filters remote fields before it writes them (#1412).
- Windows checks system executable paths. Git checks ignore repository hooks and file monitors, and probes use private working directories (#1412).

### Internal

- Compatibility tests now check CLI JSON, MCP tools and ESM exports against the v3.0.0 snapshot (#1426).
- Catalog tests now check that incompatible or unreadable caches fall back to the bundled rules for v3 (#1424).
- JSONC, TOML, YAML and Markdown front matter share four parsers. Node supplies `RegExp.escape` and `DisposableStack` without runtime packages (#1183) (#1368) (#1374).
- CI uses Node.js 26, skips heavy macOS jobs in the merge queue and gives ready releases priority over drafts (#1399) (#1380) (#1398).
- Live install tests prepare Go for gopls and uv for Ruff and BasedPyright (#1391) (#1395) (#1393).
- Screenshot capture rejects repeated title bars. The gallery counts selected Nerd Font actions and recognizes ASCII dialogs over dividers (#1371) (#1304).
- Antigravity reviews read prompts from stdin. Codex reviews run read-only, and lint enforces smaller file and function limits (#1303) (#1412) (#1325).

## [2.18.0] - 2026-12-20

You can now change keyboard shortcuts in Preferences and review individual Doctor edits in an MCP client.

### Highlights

- Press `P` to open Preferences, then `[` from the first category to reach Shortcuts. Select an action and press `Enter` to change its key (#1296).
- Installed and Discover share seven type badges. Distinct colors and icons help you spot updates and repairs across themes (#1370).
- Ask your MCP client for `hm-triage`, `hm-mcp-sync` or `hm-checkpoint` to plan a repair, compare registrations or check a backup (#1273).

### Added

- Shortcuts take effect immediately. Press `r` to reset one shortcut or choose **Reset all shortcuts** and confirm with `y` (#1296).
- MCP clients can read cached versions, Doctor rules, MCP registrations and metadata for the latest snapshot without network access (#1273).
- Clients that send a progress token receive updates during full-host Doctor and WSL scans (#1274).

### Changed

- `hm discover feeds --plain` separates the action and feed ID with a tab for add, remove, enable, disable and refresh (#1364).
- `hm doctor <id>` now rejects JSON, GitHub annotations, `--report` and `--bug-report`. Omit the ID for those modes (#1362).
- All version commands reject `--json` with exit code 2 (#1363).
- Config and feed commands reject extra arguments before they write changes (#1366).

### Fixed

- `hm status` offers Cargo updates for Atuin and Zellij on macOS and Linux, including WSL (#1293, #1320).
- Local npm updates now report blocked install scripts even when npm exits successfully. Doctor flags broken launchers for repair (#1321).
- `hm discover feeds refresh` exits with code 1 when offline mode blocks every request and no requested feed has a cached copy (#1365).
- Bug reports name the first failed item in the latest complete batch summary (#1369).
- Registry refreshes ignore cache entries with future timestamps (#1356).
- Clock changes no longer affect lock waits or remote retry deadlines (#1355).
- Failed lock writes no longer risk closing the same descriptor twice or removing a replacement lock (#1361).
- Windows telemetry workers retry temporary lock failures before they drop a batch (#1373).
- WSL dotfile sync reports failures when it cannot remove a temporary copy (#1048).

### Security

- With `--allow-write`, MCP v2 clients can show a redacted diff and request one-time approval for one supported MCP or LSP config edit (#1274).
- `hm_doctor_live` needs `--allow-network` and can send configured credentials to MCP servers. `hm_refresh_versions` also needs `--allow-write`. Offline mode blocks both tools (#1273).
- If npm blocks an OpenCode install script, `hm` asks before it approves the pinned package or rebuilds it (#1321).

### Internal

- Split the scanner, desktop detection and utilities into smaller modules (#907, #995, #992).
- Split backups, dotfiles, MCP sync and project audits into smaller modules (#1159, #1158, #994, #991).
- Separated the updater and self-update code into modules (#996, #905).
- Split Doctor, shared CLI helpers and TUI settings into modules (#993, #908, #998).
- Reused file walkers, builders and TUI refresh logic across commands (#1042).
- Documented intentional error handling and switched network cancellation to `AbortSignal.any()` (#1048, #1354).
- Organized tests by domain, shared fixtures and replaced slow subprocess and timer tests (#1165, #1150, #1148).
- Added test timing budgets, an import-based test selector and a streaming reporter for flaky tests (#1149, #1147, #1358).
- Added coverage gap reports and more module thresholds. The default branch coverage minimum rose to 79% (#1145, #1352).
- Removed Node.js 20 test fallbacks and set the JavaScript type check target to ESNext (#1352, #1357).
- Updated catalog checks for Zoekt and tmux and kept Stagehand in upgrade tests without a launcher (#1319, #1292).
- Removed Windows remote startup from the backup soak isolation test (#1382).
- Marking a PR ready no longer repeats CI. The acceptance gate rechecks failures after CI finishes (#1377, #1378).

## [2.17.2] - 2026-12-19

Windows scans no longer open Windows Terminal Help when `hm` checks for Worktrunk.

### Highlights

- Run `hm update` for the latest stable release. To install a prerelease, pin its tag (#1353).
- If Windows Terminal comes first on `PATH`, `hm` keeps looking for Worktrunk, including in `.cargo/bin` (#1331).

### Changed

- CLI help, the manual, and upgrade instructions now use `hm update`. The deprecated `hm self-update` alias still works in v2.x (#1353).

### Fixed

- Worktrunk scans skip `wt.exe` in `Microsoft\WindowsApps`, `Program Files\WindowsApps`, Windows Terminal package directories, and links to those locations (#1331).

### Internal

- Release checks reject unpublished comparison tags. The release workflow builds the PR list from the previous published stable release (#1351).
- The v2.17.1 notes now cover the halted v2.17.0 tag. The same correction applies to v2.16.2 and v2.14.1 (#1351).

## [2.17.1] - 2026-12-19

A timeout in the unsharded Windows Node.js 20 check halted publication after we tagged v2.17.0, so v2.17.1 is the first published v2.17.x release.

> [!IMPORTANT]
> Upgrade to Node.js 22 or newer before you update `hm`. The last published version that supports Node.js 20 is v2.16.2 (#1311).

### Highlights
- Run `hm discover for-you` in a repository to see which tools match its files and your installed harnesses (#1039).
- Preview registration in eight supported clients with `hm mcp-server install --all-harnesses --dry-run`. After installation, check each launcher with `hm mcp-server verify` (#1275).
- Press `a` in Doctor to ask an agent about any finding. Use `S` or `Ctrl+A` to select or clear all visible fixable findings (#1284).

### Added
- Browse `hm discover essential` or filter by category to find worktree managers, sandboxes, model routers, and other tools (#1041).
- Subscribe with `hm discover feeds add <url>` or press `F` in Discover. Press `f` to cycle through feeds (#1167, #1170).
- Use the bundled `skill-hm` companion skill to guide an agent through setup and diagnostics (#1263).
- Preview fixes without write access, explain findings, and check MCP registrations with `hm_doctor_plan`, `hm_doctor_explain`, and `hm_mcp_health` (#1272).
- Doctor warns when your shell can find a CLI but its directory is missing from the saved PATH (#1250).

### Changed
- The CLI, installers, and WinGet now require Node.js 22 or newer (#1311, #1318).
- The TUI explains the selected row in the footer and gives names and issue titles more room in narrow terminals (#1265, #1266).
- Enable mouse details with `hm config hover auto` or press `F6` to cycle through details from the keyboard (#1267).
- In Ecosystem, use `H` for unconfigured items. In shell profiles, use `h` for history, `d` for a diff, and `u` to restore (#1284).
- The stdio server supports MCP v2 discovery and four earlier protocol versions. Diagnostic responses have a 256 KiB limit (#1269, #1272).
- Doctor separates data from cache, excludes Hermes runtimes, and reports how much cache the retention policy lets you remove (#1252, #1254).
- Node.js warnings show how to silence them and repeat at most once a day for routine commands with a working cache (#1248).
- Windows cache locks no longer start PowerShell on every lookup (#1101).

### Fixed
- On Node.js 22, inventory checks keep the process alive until they finish (#1307).
- Windows launchers check the final path when a WinGet link needs a larger buffer (#1309).
- Doctor shows skill findings in text output, marks manual repairs, and points to `hm skills --budget` for combined startup costs (#1201, #1244, #1247).
- Doctor explains slow MCP starts, broken skill links, and read-only plugin copies, and suggests a valid backup setting (#1197, #1217, #1218, #1219).
- Doctor distinguishes saved PATH problems from temporary shell entries. On Windows, `hm undo` and `hm backup restore` restore the user PATH from Doctor receipts (#1199, #1255).
- OpenCode checks use the same credential paths and report when they cannot inspect credentials. MCP setup respects OpenCode JSONC and Antigravity configs (#1245, #1249, #1268).
- Skill sync skips `.git`, stops on invalid sources, and no longer prompts for an ambiguous source with `--yes` (#1202, #1043).
- Offline install previews use the local catalog. Install prompts keep diagnostics off stdout, and subcommand help omits root-only version flags (#1043).
- Mouse drags no longer trigger buttons. Confirmation checkboxes respond to clicks, dialogs fit narrow screens, and the Settings Advisor keeps `W review` visible (#1046, #1253, #1267, #1282).
- Update checks recognize standalone Rustup, Windows shims pinned to Node, and the Node runtime bundled with Hermes (#1114, #1155, #1200).
- Config and cache paths honor the supplied home directory. Verified file removal works on volumes without hard links (#1100, #1135).

### Security
- Doctor skips Windows junctions when it measures cache and data sizes (#1307).
- Discover marks feed-only results as unvetted and excludes them from automatic installs. Feed refreshes check HTTPS redirects and timestamps before caching data (#1170, #1295).
- MCP verification refuses custom launchers. Doctor backs up the client config before it repairs a stale launcher in read-only mode (#1275).
- Hardened handling of untrusted text and Windows device names. Live upgrade checks use pinned, hash-checked uv wheels when uv is missing (#1111, #1295).

### Internal
- Split Windows compatibility tests into four shards each for Node.js 22 and 24 in release and nightly QA (#1314).
- Prevented background backups from racing test cleanup, stabilized dialog paging tests, and extended Windows startup deadlines in smoke tests (#1315).
- Addressed 15 CodeQL notes in probes, terminal drivers, and the Windows launcher (#1309).
- Split large modules, tightened size limits, improved filesystem lint checks, and cleared Code Quality findings (#1168, #1047, #1294, #1295).
- Added shared documentation checks and compatibility checks for CLI JSON, MCP schemas, and the JavaScript API (#1198, #1086).
- Added POSIX PTY and Windows ConPTY tests, weekly mutation tests, and accessibility, scale, and resource leak checks (#1049, #1111).
- Added live Discover install and upgrade checks across Linux, macOS, and Windows. Fixed older-version fixtures for missing package managers and conflicting runtimes (#1187, #1276, #1277, #1154, #1116).
- Fixed Windows test concurrency and lock handling, retried truncated Node 26 coverage reports, and reduced checkout failures on main (#1246, #1285, #1271, #1291).
- Added Antigravity review support, required an explicit review verdict, and refreshed acceptance checks after CI finishes (#1251, #1131, #1181).
- Added optional Jev checks for duplicate candidates, screenshots, sensitive data, documentation, and upstream release notes (#1052, #1088, #1110, #1133, #1129).
- Extended worker checks and added experimental failure classification, model selection, comment filtering, and review triage (#1136, #1127, #1128, #1134, #1132).


## [2.16.2] - 2026-12-17
First published `v2.16.x` release, delivering the full `v2.16` feature set plus Windows Node 20 directory-junction detection and Node 20/22 release-gate compatibility fixes (`v2.16.0` and `v2.16.1` were tagged but halted before publishing at the Node 20/22 pre-publish gate).
The Node.js 20 and 22 checks halted publication of v2.16.0 and v2.16.1. The first published v2.16.x release is v2.16.2.
> [!NOTE]
### Highlights
- **Backup Time Machine and encrypted offsite remotes (`hm undo`, Manifest v2):** Unified pre-mutation backup guards, snapshot verification and repair, `hm undo` with human-readable refs and symlink rollback, an interactive 3-pane Time Machine explorer in the TUI, configurable retention tiers and store caps, shell profile backups, and encrypted offsite backup remotes (#644, #645, #646, #647, #648).
- **Guided setup and harness settings advisor (`hm setup`, TUI `W`):** Added versioned per-release recommendation rounds for `hm` and detected AI harnesses with secret-redacted diff previews and automatic pre-mutation backups (#894, #895).
- **Stronger Doctor verification, batching, and sandboxed agent handoff:** Added live post-fix verification with prompted rollback for eligible fixes across harnesses, LSPs, and MCP servers, batch Doctor checks/fixes, work-safe offline diagnostic exports (`hm doctor export -o <file>`, TUI `E`), past-fix auditing (`hm doctor --audit-fixes`, TUI `A`), reviewed bug filing on fix-all failures, and isolated troubleshooting scratch workspaces with a two-way `hm` MCP bridge for `[a]` Ask Agent (#1026, #1027, #1028, #687, #922, #923).
- **SBOMs, repro bundles, and cross-machine compare:** Added CycloneDX 1.6 `hm sbom` generation, `hm repro capture`/`inspect`/`apply --provision` with sandbox replay and fidelity diffs, read-only remote data RPCs with cross-machine `hm remote compare` and a TUI compare modal, and live agent state for Rex and Herdr panes in `hm ps` and TUI `M` (#1070, #1071, #669, #1078).
- **Cross-OS reliability and supply-chain hardening:** Fixed Windows ARM64 Node.js and `gh` WinGet detection, detached PowerShell Node.js upgrades, `uv` OS certificate retries, duplicate skill and `lsp-unwired` false positives, gated releases on bare ARM64 Ubuntu, and added independent nightly npm upgrade/rollback matrices and live upstream drift monitoring (#1060, #1074, #1021, #1019, #911, #819, #816, #724).

### Added
- Unified pre-mutation backup guard, failure policy, manifest verify/repair, and sync/async backup parity (#644, #837).
- `hm undo`, snapshot refs, local-time labels, managed symlink rollback, CLI/TUI parity, and the interactive Time Machine Backup Explorer in the TUI (#645, #646).
- Unified backup exclusion policy, configurable per-tier retention and store size caps, shell startup profile backups, and CLI auto-backup (#647).
- Backup Manifest v2 and encrypted offsite backup remotes (`hm backup remote`) (#648).
- Guided Settings Advisor (`hm setup` and TUI `W`) with versioned per-release rounds and detected AI harness config recommendations with diff previews and auto-backup (#894, #895).
- Isolated troubleshooting scratch workspaces with a two-way `hm` MCP bridge (`hm_troubleshoot` / `hm troubleshoot-report`) when pressing `a` in Doctor or Output modals (#1026).
- Live post-fix harness, LSP, and MCP verification that offers interactive rollback for eligible fixes on regression, plus fix-all failure capture with reviewed bug filing (#1027, #1028).
- Batch Doctor checks/fixes and work-safe offline diagnostic bundle exports (`hm doctor export -o <file>`, TUI `E`) (#687).
- Past-fix audit (`hm doctor --audit-fixes`, TUI `A`), required `verifiedAt` guidance provenance, and Doctor rule-quality fixtures (#922, #923).
- Backup-guarded `hm skills split`, harness skill lazy-load toggles, and oversized skill review and replacement from Doctor and Skills (#743, #786).
- CycloneDX 1.6 `hm sbom` with auto-SBOM support, `hm repro capture`/`inspect`/sandbox replay, and `hm repro apply --provision` with fidelity diffs and TUI/bug-report integration (#1070, #1071).
- Read-only remote data RPCs, cross-machine comparison (`hm remote compare`), and the TUI compare modal (#669).
- Strictly opt-in local-only feature usage counters (`hm telemetry`, `hm config telemetry on`) with `DO_NOT_TRACK`, `HM_NO_TELEMETRY`, and CI suppression and zero network transmission (#302).
- Live agent state badges for Rex and Herdr panes in `hm ps` and the TUI `M` modal, plus separate Superlogical Rex client/server detection (`util-rex-server`) (#1078, #1018).
- Detached PowerShell handoff for Windows Node.js upgrades (`hm update-node`) (#1060).
- Upgraded the TUI About modal littledog industries portrait to a 56x26 quadrant HD logo (#1015).

### Changed
- Downgraded optional unrequired toolchains and retained `.old` rollback binaries / `.broken-*` dirs to `[manual]` guidance in Doctor (#909, #952).
- Moved `Ask another agent...` into `More options` in Action Menus and documented `ask-agent` (#988).
- Hid `u update` in the TUI when the selected tool is already up to date, enforced strict case-sensitive shortcuts matching displayed keycaps, and polished narrow Recorded Errors, Shell columns, Statuslines, Installed hints, and Palette layout (#942, #1022, #813).

### Fixed
- Detected Windows directory junctions via `lstat` on Node 20 across backup, skill-size, drift-store, and repro walkers so junctions are never traversed or backed up as regular directories (#1166).
- Unified WinGet Node.js owner probing and upgrade guidance, classified Windows ARM64 Node.js and `gh` WinGet sources accurately, and handled Node.js upgrade plan edge cases (#1074, #1021, #1019, #714).
- Retried `uv self update` with OS system certificates on `UnknownIssuer` errors (#1020).
- Listed Rex 1.0.2 live panes per session via `block.method` process (#1085).
- Handled read-only Claude plugin cache skills cleanly, skipped external-repo and illustrative skill script references, aligned CRLF/LF and companion-file comparison for duplicate skills, and deduplicated `SKILL.md` warnings by realpath (#1073, #1023, #919, #920).
- Stopped `lsp-unwired` false positives on Claude plugins, OpenCode configs, and Windows shims (#911).
- Verified toolchain installer binary presence, aligned tiers, deduplicated `uv`/`uvx`, detected off-`PATH` toolchains in standard locations and saved `PATH`, ignored absent `~/.dotnet/tools` entries, and broadcast Windows `PATH` updates (#955, #738, #737).
- Honored `CODEX_HOME` and `XDG_CONFIG_HOME` for harness MCP config paths (#622).
- Showed an overall success/failure summary for multi-item TUI updates (#1017).
- Skipped Windows host registry probes under `HM_DISABLE_HOST_DISCOVERY` and raised the Windows hostile-env matrix timeout (#1062).

### Security
- Replaced unpinned `npm install` in `nightly-qa.yml` with a SHA-512 verified tarball fetcher (#1056).
- Hardened workflow secret scoping, job timeouts, concurrency cancellation, and WingetCreate pinning (#1007).
- Queried generic secret-scanning alerts in `scripts/check-release.mjs` (#1006).
- Required the `security-lint` gate on pull requests and pinned shared `littledog-inds/.github` reusable workflows through `v1.2.2` (#777, #1003, #1044, #983, #984, #1113, #1144).

### Internal
- All nine release checks now pass across Node.js 20, 22, 24, and 26. Normalized `fs.readlinkSync()` trailing backslashes on Windows Node 20 junction assertions in `test/backup-win20-junction-1166.test.js` and `test/skill-size-732.test.js`, switched `scripts/upstream-harness-acceptance.mjs` sandbox cleanup to async `fs.promises.rm` with backoff retries on `ENOTEMPTY`/`EBUSY`/`EPERM`, and added settled-state polling to PgUp/PgDn modal assertions in `test/tui-modal-parity-262.test.js` (#1174).
- Isolated mocked Doctor diagnostics in `test/tui-interactive.test.js`, emitted standard Windows npm `.cmd` shims in Fuzz Monkey downlevel fixtures, and stabilized Windows `cli-matrix` shims and V8 coverage stripping (#1162, #1163).
- Gated releases on bare ARM64 Ubuntu with WSL isolation checks, added nightly published npm upgrade and rollback matrices, and added daily live upstream catalog/registry/skill-selector drift monitoring (#819, #816, #724, #1001).
- Automated the TUI UX surface registry, invariants, and continual review pipeline, added Fuzz Monkey history ledger/dashboard (`qa:history`), dirty-network and clock-skew suites, downlevel prerequisite invariants, and advisory replay-tape deduplication (#755, #727, #723, #654, #843).
- Modularized `runTui` into session controllers, `src/doctor-fixers.js` into `src/doctor/fixers/`, and `src/live-probes.js` into `src/probes/` (#822, #485, #868).
- Cut CI runner minutes ~50% via deduplication and Draft PR gating, honored `HM_TEST_CONCURRENCY` across test/coverage/preflight/hostile-env scripts, scaled pre-commit review effort by diff size and risk with round-2+ context, and hardened Jev AC preflight diff compaction and base fallback (#1087, #1013, #1142, #1091, #981, #1064).
- Wired org-wide PR lifecycle and AC gate workflows, froze the evergreen Dev Tooling & CI milestone budget, added Copilot PR review instructions, hardened `.gitignore`, updated moved upstream catalog repositories, and audited docs (#985, #979, #1005, #1125, #1014, #1009, #1080, #982, #1065, #990).

## [2.15.0] - 2026-12-14
This release adds skill context-budget auditing (`hm skills --budget`), `hm update --dry-run`, a quieter TUI with 3-action Enter menus and persisted activity logs, broad Doctor and cross-OS update accuracy fixes, and dedicated attested Homebrew and WinGet release assets.

### Highlights
- **Skill context budgets (`hm skills --budget`):** Measure per-harness skill context overhead, lint progressive-disclosure hygiene, and flag oversized skills before they crowd your agent's prompt window (#742, #798).
- **Quieter TUI, 3-action Enter menus, and activity log bug reporting:** Simplified the main header and footer chrome, trimmed Enter menus to three primary actions plus `More options`, persisted TUI notices to the activity log so you can file bugs directly from log entries or footer warnings (`!`), added a configurable default `askAgent` for Doctor handoffs, and added an animated littledog portrait with clickable links in About (#754, #751, #864, #863, #783, #733).
- **Cross-OS Doctor and update accuracy:** Fixed fifteen live-reproduced Doctor and update false positives across Windows, macOS, and WSL, including native Windows `.exe` MCP runners, bounded diffs on large config files, POSIX `~/.zshrc` PATH detection, WSL `/mnt/<drive>` isolation, Cursor auth detection, hook timeout warnings, `hm update --dry-run` / `--all --check`, WinGet `winget upgrade`, `util-rustup` normalization, OS-system/bundled utility filtering, and macOS `0.0.0` `Info.plist` versions (#906, #912, #913, #915, #916, #917, #918, #921, #925, #926, #932, #933, #934, #935, #936).
- **Dedicated attested release assets and org security hardening:** Shipped separate attested Homebrew tarballs and `winget` ZIPs for clean channel attribution, moved Homebrew tap bumps to checked PRs, scoped release and QA secrets to GitHub Environments, and enforced org-wide `refs/tags/v*` creation rulesets (#781, #804, #778, #779, #898).

### Added
- Per-harness skill context budget reporting (`hm skills --budget`) and progressive-disclosure Doctor checks (#742).
- `hm update --dry-run` and `--all --check` / `--id --check` preview modes (#935).
- Persisted TUI activity log notices with direct GitHub bug filing from selected log entries, plus `!` bug reporting from footer warning/error notices and Recorded Errors (#864, #863).
- Configurable default Ask Agent (`askAgent`) in config and TUI settings to skip the intermediate agent picker on Doctor handoff (#783).
- Animated littledog portrait and clickable links in the TUI About modal (#733).
- Post-install verification for MCP server commands and skill directories after exit-0 installs (#698).
- Dedicated attested Homebrew release tarball (`harness-mgr-v<version>-homebrew.tar.gz`) and WinGet ZIPs (`harness-mgr-v<version>-winget-{x64,arm64}.zip`) (#781, #804).

### Changed
- Decluttered the main TUI footer and top-bar chrome, and grouped Enter action menus into three primary actions plus `More options` (#754, #751).
- Classified x64-only upstream binaries on ARM64 as informational instead of warnings, and separated info data footprints from cache-bloat warnings (#735, #913).
- Gated `path-hygiene` safe-auto tier to Windows so POSIX `--fix` does not advertise skipped auto-fixes (#918).
- Switched GitHub issue templates and `.github/release.yml` to the universal `littledog-inds` `type:*` / `outcome:*` label taxonomy (#882).

### Fixed
- Stopped flagging or `cmd /c`-wrapping bare `uvx` and similar MCP runners on Windows when they resolve to native `.exe` binaries (#906).
- Rendered bounded diff hunks for large files like `~/.claude.json` during Doctor confirm-with-diff instead of printing `(no differences)` (#912).
- Stopped hook-timeout warning spam on normal hooks and prevented the Doctor fixer from injecting unsafe `1s` or `30s` timeouts (#921).
- Detected existing `~/.zshrc` PATH exports without duplicate safe-auto edits, fixed `sh`/`dash` profile handling and `0775` UPG trust checks, and ignored Claude Code's managed `~/.claude/skills/synced/` cache (#917, #915).
- Excluded Windows `/mnt/<drive>` interop entries from WSL Linux path-hygiene checks, skipped Windows host homes as Linux workspaces in WSL, and fixed WSL mount aliases in PATH lookups and Doctor suggestions (#925, #926, #862, #731).
- Detected Cursor CLI auth through `CURSOR_API_KEY` and desktop `state.vscdb`, and recognized Antigravity CLI OAuth credentials (#916, #782).
- Fixed `hm update` on Windows to run `winget upgrade` and detect WinGet-installed `gh` CLI, normalized `util-rustup` versions across OSes with Homebrew latest checks, stopped flagging OS-system (`/usr/bin/jq`) or harness-bundled utilities as outdated, and treated placeholder macOS `0.0.0` `Info.plist` versions as unknown (#933, #934, #932, #936).
- Fixed workspace skill truncation reporting, structured dangling skill symlink previews, Windows Hermes root isolation, rules sync prune and drift follow-ups, updater ownership and backup scope checks, CLI quiet sync and option validation, WinGet catalog and policy checks, npm `allowScripts` pin verification, zsh hook option parsing, Vitest and `upstash/context7` catalog skill selectors, and Windows `.old` locked-file messages (#798, #728, #747, #805, #838, #860, #734, #706, #787, #682, #741).
- Propagated `HM_CACHE_DIR` / `--url` hints on Windows remote ownership failures and enforced `--timeout` / abort during Windows pipe identity checks (#587, #586).

### Security
- Removed the shared `os.tmpdir()` fallback from cache coordination directories and hardened backup lock putback races and guard draft tokens (#826, #801).
- Scoped release and QA secrets to `release` (`v*`) and `qa-ledger` (`main`) GitHub Environments, switched `homebrew-tap` bumps to checked PRs, and documented org `refs/tags/v*` tag rulesets (#898, #778, #779).

### Internal
- Renamed QAos Monkey to Fuzz Monkey with attribution to Netflix Chaos Monkey, moved Fuzz Monkey Downlevel to a 3-hour schedule, added pm-mode shims for sandboxed prerequisite installs, and reduced `verify-distribution.yml` to weekly (#840, #865, #825, #884).
- Added doc, screenshot, and JSDoc freshness gates (`test/docs-freshness-835.test.js`), PR installer checks and pre-tag release dry runs, docs-only CI fast paths, blocked/needs-rebase PR operational labels, a daily Milestone Rebalancer workflow, scheduled AI triage sweeps for bot-filed issues, and reduced merge conflicts in `man/hm.1` and `docs/trust-index.md` (#835, #839, #856, #848, #828, #889, #795).
- Added Jev-backed developer tooling: shadow-mode CI failure triage, fail-fast acceptance-criteria preflight, pre-commit repeated-HIGH loop breaker, bounded evidence-claim verifier, and missing `VERDICT:` recovery with token usage logging (#850, #855, #858, #859, #857, #892, #893).
- Hardened the CodeQL `file-system-race` lint rule, fixed Windows Node 24 coverage retries, and bumped `@openai/codex` dev tooling to `v0.177.4` (#768, #817, #976).

## [2.14.1] - 2026-12-13
First published `v2.14.x` release, delivering all `v2.14.0` features plus a Windows fix for the pre-publish installer E2E check (`v2.14.0` was tagged but halted before publishing when that check failed).
The Windows installer check halted publication of v2.14.0. The first published v2.14.x release is v2.14.1.
> [!NOTE]
### Highlights
- **Broader `hm update` and LSP/Desktop wiring:** `hm update` now upgrades utilities, language servers, desktop apps, and WSL tools through their owning package manager; catalog LSP installs wire directly into detected harnesses with a Tier 2 `lsp-unwired` fixer; desktop installs wire companion CLIs, support Linux installers, and support `hm uninstall` for apps and harnesses (#632, #631, #637, #681).
- **Node.js manager and LTS/EOL Doctor checks:** `hm doctor` and `hm status` identify the manager behind your `node` binary (nvm, fnm, mise, Volta, Homebrew, Scoop, WinGet, distro packages), flag EOL or outdated runtimes, and offer manager-aware upgrades or reinstall notices (#595).
- **Ten promoted Doctor fixers:** Promoted ten manual findings to previewable Tier 1 and Tier 2 auto-fixers (strict JSON trailing commas, duplicate/missing-timeout hooks, `.gitignore` rules, dangling instruction/skill symlinks, missing MCP/instruction files, and install/arch issues) backed by pre-mutation snapshots (#633).
- **Statuslines, shell profiles, and recorded errors:** Added `hm statusline` (`sync`, `render`, Doctor checks, and Ecosystem section) across five harnesses, `hm shell` for redacted shell startup profiles and backup diffs, and `hm errors` plus the Recorded Errors TUI tab for deduplicated batch GitHub issue filing (#667, #668, #675).
- **Safer backups and concurrent write durability:** Guarded atomic writes with `expectedHash` conflict checks, directory commit locks, and real `SIGKILL` crash-recovery tests; stopped `hm backup restore` from writing through skill symlinks or Windows junctions; and masked env/header secrets in backup diffs with redacted export/import (#657, #708, #643).
- **Platform assets note:** macOS and Linux (x64 and ARM64) use the architecture-independent npm tarball (`.tgz`) or Homebrew formula; per-architecture `.zip` release assets (`win-x64`, `win-arm64`) are Windows-only for the native `hm.exe` launcher.

### Added
- `hm update` support for utilities, LSPs, desktop apps, and WSL owning managers, plus shared install specs, `pipx` Aider, and `@factory/cli` Droid routing (#632).
- `hm doctor` and `hm status` Node.js version-manager detection, cached Active LTS/EOL checks, and manager-aware `node-eol`/`node-outdated` upgrades (#595).
- Ten promoted Doctor auto-fixers covering JSON trailing commas, hook duplicates and timeouts, `.gitignore` leaks, dangling links, MCP insertions, instruction creation, and install findings (#633).
- `hm statusline` (`list`, `sync`, `render`), Doctor `statusline-broken` checks, backup capture, and the Ecosystem Statuslines section across Claude Code, Codex, Gemini CLI, OpenCode, and Hermes (#667).
- `hm shell` (`--show`, `--diff`, `--json`) and Ecosystem Shell Profiles viewer with structural secret masking and Time Machine backup diffs (#668).
- Redacted local error journal (`errors.jsonl`), `hm errors` (`list`, `upload`, `dismiss`, `clear`), and the Bug Report Recorded Errors tab (`Tab`) with status refresh and one-shot batch upload (#675).
- Catalog LSP harness wiring during `hm install`, Doctor `lsp-unwired` Tier 2 fixer, and ordered prerequisite install plans with a single confirmation prompt (#631, #681).
- Companion CLI wiring for desktop installs, Linux app installers, post-manual rescan, and `hm uninstall` for desktop apps and harnesses (#637).
- `hm rules sync --prune` for dropped sync targets, installed-harnesses default scope, and Doctor rule-drift and dangling top-level link checks (#634).
- `hm backup export --redact`, `hm backup import`, and `hm dotfiles protect` to keep secrets out of exports and tracked dotfiles (#643).
- Linux package manager fallback, Antigravity (`agy`) install spec, and LSP environment bin directory detection (#686).

### Changed
- `hm rules sync` now targets installed harnesses by default instead of writing configs for uninstalled tools (#634).
- Expanded `hm doctor`, backup, and clean coverage for `herdr`, Windows Hermes paths, tool binaries, and config syntax checks (#636).
- Preserved unknown `ui.*` keys in `config.json` across upgrades and rollbacks (#655).

### Fixed
- Prevented `hm backup restore` from following skill symlinks or Windows junctions and overwriting canonical target files (#708).
- Filtered WSL `/mnt/<drive>` Windows interop `PATH` entries across all remaining scanners and added a Doctor hint when running Windows-hosted `hm` inside WSL (#683).
- Fixed same-file duplicate hook detection, `PATH`/relative/unset-variable checks, and Gemini/Hermes hook scanning (#635).
- Kept LSP version probes read-only during `hm doctor --dry-run` (#716).
- Fixed Windows config-purge file ID precision (`BigInt`), lock-release races in `readRegularFileNoFollowSafe`, and custom global npm prefix `.cmd` ownership checks (#792, #756).
- Fixed pre-release CLI audit findings: deferred `hm errors upload --dismiss-offline` mutations until after validation and confirmation, fixed `hm shells --diff` alias parsing, added `errors` to signal-aware commands, excluded `OFFLINE_MODE` from defect recording, gated stderr ANSI color on `stderr` in `shell.js` and `packages.js`, and synced `docs/cli-reference.md` and `hm --help` signatures (#810).
- Fixed pre-release TUI audit findings: preserved Recorded Errors busy state across `Tab`/reopen to prevent duplicate uploads, wired `lsp-unwired` Inspector and Enter menu actions, aligned Installed `u` with owning-manager updates for WSL/apps/LSPs, routed Recorded Errors mouse wheel scrolling to the error list, and hid `r restore` on Shell Profiles without a backup (#811).

### Security
- Masked environment and HTTP header secrets in backup diffs, refused symlink leaks in `hm dotfiles`, and added redacted backup export and import (#643).
- Added `expectedHash` lost-update protection, directory commit locks with NTFS short-name and case-alias guards, and real `SIGKILL` crash-recovery coverage for file mutators (#657).

### Internal
- On Windows, `scripts/prepublish-e2e.mjs` now runs the adjacent `npm-cli.js`, checks that `install.ps1` rejects an invalid `BinDir` before testing a profile with spaces and Unicode, and passes ZIP paths to `Expand-Archive` through environment variables (#830).
- Enforced a downward-only CI file and function LOC ratchet (`.size-ratchet.json`), audited mutation-path empty `catch` blocks with a lint baseline, and expanded JSDoc `tsc` type-checking to 100% of `src/` LOC (#559, #557, #484, #719).
- Added single-source TOML/JSONC scanners with a Python `tomllib` differential oracle (#649).
- Added QAos Monkey seeded lifecycle and downlevel update QA runners (`chaos-nightly.yml`, `chaos-downlevel.yml`), hostile paths/locales CI legs, upstream harness acceptance tests, bidirectional state upgrade/rollback tests, and real Actions install checks for npm, Homebrew, WinGet, and Windows ZIPs (#630, #650, #652, #655, #658, #680, #764, #789, #790).
- Shifted `actionlint`, `zizmor`, and recurring CodeQL pattern checks left into `npm run lint`, added Windows PR lifecycle E2E and a manual `verify-secrets.yml` workflow, tuned merge-queue CI legs, and fixed Windows CI test and `npm pack` timeout flakes (#744, #748, #757, #758, #763, #774, #799, #823).

## [2.13.0] - 2026-12-11
This release wires catalog MCP servers and skills directly into detected harnesses during `hm install`, adds symmetric `hm uninstall`, resolves multi-copy skill version drift with `hm skills sync` and a Tier 2 Doctor fixer, verifies binaries and `PATH` after installs, isolates WSL `/mnt/<drive>` scans and honors `CODEX_HOME`, slims `README.md` with automated doc and command checks, and hardens Windows remote security, backups, and CI supply-chain gates.

### Highlights
- **End-to-end MCP and skill installs (`hm install`):** Installing a catalog MCP server registers it across detected Claude Code, Codex, Gemini CLI, Cursor, and OpenCode configs using atomic writers and pre-mutation backups, and installing a catalog skill links it into detected harnesses via symlinks or Windows junctions with zero version drift (#613, #617).
- **Symmetric `hm uninstall` (alias `remove`):** Uninstall catalog MCP servers (deregistering harness configs and removing the package), skills (removing canonical dirs, links, and lockfile entries), utilities, and LSPs from the CLI or TUI (`X` and Action Menus) with pre-mutation backups (#614).
- **Skill version-drift resolution (`hm skills sync`):** Detect drifted multi-copy skills, sync them to one canonical copy via `hm skills sync`, Tier 2 Doctor `skill-override`, or the TUI Resolve Skill Drift modal, pin intentional overrides, and surface post-update drift hints with opt-in `autoSyncSkills` and MCP `hm_doctor_fix` support (#583, #584).
- **Post-install verification and sandbox real probes:** `hm install` checks that the installed executable runs on `PATH`, reports its version, and skips redundant reinstalls unless `--force` is passed; `HM_SANDBOX_PROBES=1` runs real probes confined inside `HM_SANDBOX_ROOT` for an offline install-verify-uninstall lifecycle E2E suite (#628, #627, #615).
- **Tighter docs and automated command validation:** Reworked `README.md` into a 72-line landing page with a dedicated `docs/install.md`, enforced doc links and line budgets in CI, swept old repository slugs, and validated every documented `hm` and `npm` command against the real CLI (#626, #598, #597).
- **Windows, WSL, and security hardening:** Verified Windows remote named-pipe server PIDs and ACL owner chains, filtered WSL `/mnt/<drive>` interop dirs on `PATH`, honored `CODEX_HOME` across MCP/hooks/Doctor, fixed clipped remote home-path redaction, renamed the WinGet `PackageIdentifier` to `LittleDogInds.HarnessManager`, and added OpenSSF Scorecard, `zizmor`, and `actionlint` checks (#526, #629, #588, #607, #497).

### Added
- Catalog `mcpConfig` entries and harness registration during `hm install <mcp-id>` (`--harnesses`, `--all-harnesses`, `--no-configure`, `--dry-run`, `--yes`, `--json`, and TUI harness picker) (#613).
- Automatic harness linking during `hm install <skill-id>` (`--harnesses`, `--all-harnesses`, `--no-link`, `--strategy link|copy`, with Windows junctions and pre-mutation backups) (#617).
- Symmetric `hm uninstall <id>` (alias `remove`) across MCP servers (`--harnesses`, `--keep-package`), skills, utilities, and LSPs, plus TUI confirmation modal, `X` shortcut, and Action Menu entry (#614, #690).
- `hm skills sync <name|--all>` (`--strategy link|copy`, `--source <scope>`, `--dry-run`, `--yes`, `--json`), Tier 2 Doctor `skill-override` fixer, TUI Resolve Skill Drift modal, and `config.pinnedSkillOverrides` (#583).
- Post-update skill drift hints, opt-in `hm config auto-sync-skills on|off`, and MCP `hm_doctor_fix` `skill-override` support (#584).
- Post-install `checkCmd`, version, and `PATH` verification in `hm install` (structured `--json` verification fields) with skip-when-installed default and `--force` reinstall override (#628).
- Opt-in `HM_SANDBOX_PROBES=1` sandbox-confined real probe mode under `HM_SANDBOX_ROOT` (#627).
- Offline install-verify-uninstall lifecycle smoke suite (`npm run test:e2e:lifecycle`) with local npm registry fixtures, live MCP JSON-RPC handshakes, backup restore checks, and opt-in `--live-network` mode (#615).
- `docs/install.md` covering every install method, upgrade path, and uninstall command, plus `test/docs-structure.test.js` (line-budget, link, and slug checks) and `test/docs-commands-validation.test.js` (live validation of every documented `hm` and `npm` command) (#626, #598).
- Pre-mutation backup guard follow-ups for batch updates, cancellations, and TUI cleanup flows (#544).

### Changed
- Slimmed `README.md` to a concise landing page linking all tracked guides and swept remaining legacy repository slugs with a CI slug guard (#626, #597).
- Renamed the WinGet `PackageIdentifier` to `LittleDogInds.HarnessManager` (#607).
- Upgraded CI workflows to Node.js 26 (keeping Node 20/22 test coverage) and adopted the shared `littledog-inds/.github` Renovate preset (#567, #499, #602).

### Fixed
- Honored `CODEX_HOME` consistently across `mcp.js`, `hooks.js`, `doctor/syntax.js`, `backup.js`, and `rules.js`, and filtered WSL `/mnt/<drive>` interop directories in `parsePathEnvDirs` and `isCommandInstalled` (#629).
- Used palette-matched drop shadows on light TUI themes and ANSI-16 fallback on `system` theme instead of a dark RGB bar (#592, #690).
- Column-aligned `?` Help Overlay descriptions, kept What's New IMPORTANT banner bullets on separate lines, and built `ux:gallery` `mcpGroups` with `groupMcpServers` (#591, #590, #593).
- Retried `saveConfig` atomic renames longer on Windows, raised the Windows `hm.exe` launcher compile timeout to 180s, and fixed Windows backup lockfile release races (#611, #556).
- Fixed `hm skills sync` activity-log recording (`skills-sync`), `-q`/`--quiet` suppression, and `SIGINT`/`SIGTERM` handling; fixed `uninstall.js` and `skill-update-hints.js` stdout/stderr ANSI stream gating; rejected extra positional arguments on `hm install`; and synced root `hm --help` signatures for `uninstall` and `skills` (#688).
- Fixed TUI post-update skill drift notice rendering, grapheme-safe ANSI sanitization in skill drift notices, Confirm modal `60x18` scroll cues and wrapped checkbox styling, Resolve Skill Drift border clipping, `--ascii` filename preservation, and Doctor stack cleanup (#690).
- Hardened `smoke-remote` gallery capture/teardown on shared sessions, isolated `HM_CACHE_DIR` in `cli-matrix`, and fixed partial-record reads in the review admission log (#531, #569, #585).

### Security
- Verified Windows remote named-pipe server PIDs and parent-directory ACL owner chains in `src/remote/win-security.js` (#526).
- Redacted home paths in `hm remote screen` even when a modal or viewport truncation clips the path mid-string (#588).
- Added OpenSSF Scorecard, `zizmor`, and `actionlint` workflow checks, resolved Scorecard findings in `secrets.yml`, and verified live GitHub Code Quality Cobertura uploads (#497, #612, #606, #608).

### Internal
- Expanded live stdio MCP E2E coverage to test every tool `inputSchema` option and fail when a handler ignores an option (#554, #589).
- Added atomic pre-launch admission for concurrent pre-commit reviews and weekly `lychee` link and catalog URL checks (#537, #498).
- Documented GitHub Code Quality coverage upload prerequisites in `docs/ci.md` (#520).

## [2.12.0] - 2026-12-10
This release transfers `harness-mgr` to the `littledog-inds` GitHub organization, adds an `--offline` kill-switch and `PRIVACY.md`, locks down remote control behind a hard disable switch and default mutation gate, introduces automatic change-detected and pre-mutation backups, redesigns What's New into three tabs, checks for shadowed `hm` installs on startup, moves self-updating to bare `hm update`, and tightens CLI flag conventions and multi-OS visual QA.

> [!IMPORTANT]
> **Repository move and deprecations:**
> - **Repository URL:** `harness-mgr` moved from `ookla-ariel-ride/harness-mgr` to `littledog-inds/harness-mgr` (#427). Existing git remotes and release redirects keep working, and cached registry metadata migrates on first run.
> - **`hm self-update` deprecated:** Bare `hm update` now updates `hm` itself (`hm update <id>` and `hm update --all` still update harnesses). `hm self-update` remains a deprecated alias through `v2.x` and will be removed in `v3.0.0` (#517).
> - **Node.js < 24 deprecated:** Running on Node 20 or 22 prints a one-line `stderr` deprecation notice (hide with `HM_NO_DEPRECATION=1`); `v3.0.0` will require Node 24 LTS (#502).
> - **Remote control mutation gate:** Writable remote control sessions now permit navigation and inspection by default while blocking host-mutating TUI actions unless started with `--remote-allow-mutations` (#496).

### Highlights
- **Offline mode and privacy transparency:** Block all outbound sockets with `--offline`, `HM_OFFLINE=1`, or `hm config offline on`, trace outbound URLs on `stderr` with `--trace-net`, opt out of `GITHUB_TOKEN` reuse, and inspect or wipe all local state via `PRIVACY.md` and `hm config purge` (#490).
- **Hardened remote control with kill-switch and mutation gate:** Disable remote control globally with `hm config remote-control off` or `HM_NO_REMOTE=1`, enforce TLS and rate limits on LAN binds, strip C1/OSC escapes from remote CLI output, and block host-mutating TUI actions from remote input unless `--remote-allow-mutations` is set (#495, #496).
- **Automatic and pre-mutation backups:** Periodic change-detected snapshots with tiered retention and pre-mutation backup guards before `update`, `repair`, `clean`, `dedupe`, and skill removal keep restore manual-only (#259).
- **Three-tab What's New and startup `PATH`-shadow checks:** Browse `Overview`, `This Release`, and `Full Changelog` tabs with a GitHub link inside What's New, and catch duplicate `hm` binaries on `PATH` at startup or after `hm update` with confirm-gated fixes (`hm doctor --fix-path`) (#513, #519).
- **Bare `hm update` and skill revision provenance:** Update `hm` itself with `hm update`, inspect lockfile commits and update sources for installed skills (including WSL), and rely on unified CLI flags (`--ci`, `-o`/`--output`, `-d`, `-f`, `--plain` on `usage`) synced across all four shell completions (#517, #514, #522, #523).
- **Multi-OS visual QA and security release gates:** Added ugly-world sandbox scenarios (`--scenario`), seeded TUI chaos fuzzing, multi-OS fleet contact sheets, animated SVG replays and soak profiling, a 297-frame theme/icon UX gallery, live stdio MCP E2E checks, and a GitHub Security alerts release gate (#443, #444, #445, #446, #448, #477, #492, #563).

### Added
- `--offline` / `HM_OFFLINE=1` / `hm config offline on|off`, `--trace-net` / `HM_DEBUG_NET=1`, `hm config github-token on|off`, `PRIVACY.md`, and expanded local-data wipe controls (#490).
- Hard remote-control disable switch (`hm config remote-control off`, Preferences toggle, and unoverridable `HM_NO_REMOTE=1`) plus TLS-required LAN binds, TTL expiry, and connection/rate limits (#495).
- Remote input source tagging (`source: "remote"`) that blocks host-mutating TUI actions with `MUTATION_FORBIDDEN` unless `--remote-allow-mutations` is passed, with `activity.jsonl` audit entries (#496).
- Automatic change-detected periodic backups (`hm config auto-backup`) with tiered retention and pre-mutation backup guards for `update`, `repair`, `clean`, `dedupe`, and skill removal (#259).
- Three-tab What's New dialog (`Overview`, `This Release`, `Full Changelog` with `[`/`]` version jumps and `O` GitHub changelog link) with no 24-item truncation cap (#513).
- Startup self-`PATH` shadow check (non-blocking TUI modal, interactive CLI `stderr` warning, post-`hm update` prompt) and `hm doctor --fix-path [--dry-run] [--yes]` (#519).
- Skill lockfile revision hashes and update provenance in `hm skills` and the TUI Ecosystem inspector (#514).
- `hm remote spawn --sandbox --scenario <name>` ugly-world presets (`bundled-utils`, `shadowed-path`, `offline`, `slow-net`, `http-429`, `corrupt-cache`, `dense-200`) (#443).
- Seeded TUI chaos fuzzer (`npm run test:fuzz:remote`), multi-OS fleet contact sheet (`npm run qa:fleet`), animated SVG replay (`hm remote animate`) and latency/memory soak profiler (`hm remote soak`), and 297-frame theme/icon UX gallery (`npm run ux:gallery`) (#444, #445, #446, #448).
- Permanent multi-dimension QA hardening suite (`test/qa-hardening-v212.test.js`) and extended live remote modal captures (What's New 3 tabs, Detail popup, Processes, Backups) (#563).
- Global `--ci`, `-o`/`--output` (including `-` for text stdout), `-d`/`--debug`, scoped `-f`/`--force`, `--plain` on `hm usage` / `hm sessions --usage`, `--new-session` / `--session-file`, `hm remote ping`, and `--json` / `--dry-run` parity on `dedupe`, `clean`, and `install` (#523).

### Changed
- Bare `hm update` now updates `hm` itself; `hm self-update` prints a deprecation warning on `stderr` in human mode and remains available until `v3.0.0` (#517).
- Migrated repository URLs, provenance checks, workflows, packaging templates, and test fixtures from `ookla-ariel-ride/harness-mgr` to `littledog-inds/harness-mgr` while preserving legacy redirect and cache-migration compatibility (#427, #563).
- Unified value-taking flag metadata in `VALUE_FLAGS` so the parser, help text, and `bash`/`zsh`/`fish`/`pwsh` shell completions (including `--action remote` and Zsh `--token-file`) stay in sync (#523, #563).
- Node.js < 24 prints a one-line `stderr` deprecation notice ahead of the `v3.0.0` Node 24 LTS floor (suppress with `HM_NO_DEPRECATION=1`) (#502).
- `hm_discover` runs faster, omits empty item fields and redundant installers, emits compact MCP JSON text, and is gated by a live stdio MCP E2E suite (`npm run test:e2e:mcp`) (#477).
- Widened the Preferences category rail on wide terminals and prevented Ecosystem Inspector CTA and path truncation (#508).
- Documented explicitly across `README.md`, `PRIVACY.md`, and docs that automatic GitHub issue submission (`--open`/`--gh`) requires a GitHub account with no anonymous relay (#490).

### Fixed
- Eliminated `--ascii` Unicode leaks (`spinner`, `·`, `→`, `—`) across every tab and modal and enforced a zero-leak check across all screens in `scripts/smoke-remote.mjs` (#510, #563).
- Fixed modal footer row-count drop (`rows - 1`), `60x18` narrow double-border slivers, floating toast border collisions, duplicate Bug Report Environment GUID lines, and `NO_COLOR` 1-cell halo geometry false positives (#506, #507, #563).
- Fixed About modal WSL status reporting, `HM_CACHE_DIR` path display, and `60x18` header `REMOTE` chip truncation (#511).
- Stopped caching failed changelog fetches, added a raw `CHANGELOG.md` fallback, and filtered npm prerelease/platform tags when resolving release notes (#524).
- Rejected `-v`/`--version` on subcommands (`ROOT_ONLY_OPTION`), guarded bare `hm repair` against unintended mutation, ensured `-h`/`--help` always wins over bad flags, rejected conflicting selectors (`--url` + `--pid`), and returned exit `2` (`ok: false`) on ambiguous `hm dedupe --yes --json` (#522, #523, #563).

### Security
- Fixed 5 open CodeQL alerts and added a GitHub Code Scanning, Dependabot, and Secret Scanning release gate to `npm run release:check -- --check-alerts` (#492).
- Stripped C1/8-bit OSC/CSI control sequences in `hm remote screen` (`--ansi`, `--json`, `--geometry`) and escaped DEL/C1 controls in `hm remote record -o -` stdout output (#495, #563).
- Enforced `HM_NO_REMOTE=1` kill-switch, loopback proxy bypass, non-private LAN source rejection, session-file directory/ownership checks, and remote-input mutation gating (#495, #496).

### Internal
- Enabled GitHub Merge Queue (`merge_group` triggers in `ci.yml` and `dependency-review.yml`) on `littledog-inds/harness-mgr` (#427).
- Extracted `src/text.js`, `src/bug-report.js`, and `src/fs-safe.js` lockfile helpers and pruned dead exports (#483).
- Uploaded Cobertura XML coverage to GitHub Code Quality, added a weekly security-alerts monitor, added Node 26 LTS testing on `main`, upgraded artifact actions to v7/v8, replaced EOL distro images in `distro-pkg-matrix.yml`, and auto-synced PR milestones from linked `Closes #N` issues (#493, #502, #503, #515).
- Staged adversarial pre-commit review across 3 rounds (`low`/`medium`/`high`) with advisory pass for P2/P3-only notes (#527).

## [2.11.0] - 2026-12-10
This release completes the `hm mcp-server` toolset with opt-in `--allow-write`, speeds up TUI startup with first-frame inventory caching and tiered refreshes, adds `hm workspace up`, `hm dotfiles`, `hm usage`, `hm log`, Discover sub-categories, an About modal, and focused bug-report diagnostics, and fixes Windows ChatGPT Desktop detection, archived Discover entries, and duplicate instruction checks.

### Highlights
- **Complete `hm mcp-server` (14 tools + `--allow-write`):** Adds six read-only tools (`hm_skills`, `hm_mcp_list`, `hm_lsp_list`, `hm_hooks`, `hm_backup_diff`, `hm_wsl_status`), opt-in `--allow-write` (`hm_backup_create`, `hm_doctor_fix` with mandatory backups), and a nine-client guide in `docs/mcp-server.md` (#405, #476).
- **Faster startup and tiered refresh:** First-frame TUI hydration reads `<configDir>/inventory-cache.json` while live scans stream in, CLI subcommands lazy-load only their own scanners, and `r` / `R` / `hm refresh <id>|--local|--versions|--all` refresh only what you need (#260, #269, #266).
- **Declarative workspace layouts and portable dotfiles:** Open multi-pane `rex`, `tmux`, or `herdr` layouts from presets or `.hm-workspace.json` with `hm workspace up`, and sync secret-safe agent dotfiles across OS and WSL with `hm dotfiles` (#301, #290).
- **Usage, activity history, and Discover sub-categories:** Inspect offline token and cost totals with `hm usage` / `hm sessions --usage`, view or clear past mutations with `hm log` and the `N` modal, and browse sub-category accordions across every Discover tab (#299, #255, #277).
- **Smarter Doctor and focused bug reports:** `hm doctor` classifies duplicate instruction paragraphs per harness with a diff-previewed Tier 2 fixer, and TUI bug reports default to scoped diagnostics for the selected item instead of dumping unrelated harnesses and findings (#459, #460).
- **About modal and Windows/Linux detection fixes:** Open the About modal (`?` then `a`, Command Palette, or Preferences), detect unified Windows ChatGPT Desktop (`OpenAI.ChatGPT` / `OpenAI.Codex`), drop archived Void Editor from Discover, and follow Linux `/usr/local/bin` symlinks to OS packages (#482, #456, #457, #458).

### Added
- About `harness-mgr` modal in the TUI (Command Palette `view:about`, `?` then `a`, or Preferences) with version, update status, license, runtime, `~`-redacted paths, and copy, update, homepage, and What's New actions (#482).
- `hm workspace list` and `hm workspace up [name]` for opening built-in (`pair`, `solo`) or repo `.hm-workspace.json` pane layouts in `rex`, `tmux`, or `herdr` with confirmation and `-n`/`--dry-run` previews (#301).
- `hm mcp-server` tools `hm_skills`, `hm_mcp_list`, `hm_lsp_list`, `hm_hooks`, `hm_backup_diff`, and `hm_wsl_status`, plus opt-in `--allow-write` (`hm_backup_create` and `hm_doctor_fix`) and expanded `docs/mcp-server.md` covering nine clients and Windows `.cmd` shims (#405, #476).
- `hm dotfiles` (`status`, `export`, `link`, `unlink`) with backup-before-link safety and Windows/WSL parity (#290).
- `hm usage` / `hm sessions --usage [--days <N>] [--json]` for offline daily and weekly token counts and estimated USD cost from local Claude Code, Codex, Gemini CLI, and OpenCode logs (#299).
- Persistent, secret-redacted activity log (`<configDir>/activity.jsonl`), `hm log` (`--limit`, `--action`, `--json`, `--clear`), saved history inside the `N` Activity & Notices modal, and `hm config activity-log on|off` (#255).
- Tiered refresh commands (`hm refresh <id>|--local|--versions|--all [--wsl]`), TUI `r` (selected item) vs `R` (full refresh), and per-layer freshness ages; Doctor copy report moves to `c` and clean `.old` moves to `O` (#266).
- Discover sub-categories across all item kinds with TUI accordion pills (`c`/`C`), `hm discover <kind> --category <slug>`, and `hm config discover-categories on|off` (#277).
- First-frame TUI inventory cache (`<configDir>/inventory-cache.json`, mode `0600`) with `hm --fresh` bypass and `hm config purge` cleanup (#260).
- Duplicate instruction paragraph classifier (`double-load` warn vs `maintenance-duplicate` info, including same-file repeats) and confirm-with-diff Tier 2 fixer in `hm doctor` (#459).
- `hm remote resize`, `hm remote screenshot --out <file.svg|png>`, `hm remote screen --geometry`, and redacted `record` / `replay` flight recorder (#447).
- Root `hm --update` / `hm -U` shorthand alias for `hm self-update` (#254).
- `hm completion fish` for Fish shells and `hm completion powershell` alias for `pwsh` (#436).
- `Code:` error-code line on human-readable CLI errors matching `--json` `"code"` fields, documented in `docs/cli-reference.md` (#436).
- POSIX `Ctrl+Z` (`SIGTSTP`) suspend and `fg` resume in the TUI (#437).
- `docs/ci.md` documenting the CI matrix, `CI Gate`, security workflows, and release pipeline (#467).

### Changed
- Bug reports triggered from a selected item, single Doctor finding, log, notice, or preview default to `focused` diagnostics instead of dumping all harnesses and Doctor findings; press `d` in the preview to cycle `focused`, `full`, and `off`, or pass `hm bug-report --scope focused|full` (#460).
- Discovery streams results per bucket and patches TUI rows by stable ID, keeping selection, scroll position, filters, and open modals intact; mutations invalidate affected cache entries (#260).
- `hm --version` and `hm --help` return before font and theme setup, TUI modals and backends lazy-load on first use, ecosystem subcommands run only their own scanner, and WSL probes run two at a time (#269).
- TUI modals share one consistent footer, render cleanly under `--ascii` and `NO_COLOR`, support `PgUp`/`PgDn`, `C` copy, and Backspace/Left navigation, and show `(CLI flag)` badges on Preferences overrides (#262).
- `SIGHUP` cancels CLI commands cleanly and exits `129` on POSIX (#436).
- Commands that take no positional arguments reject stray arguments with exit `2` and `UNEXPECTED_ARG` (#436).
- `package.json` `"main"` now points to `./src/api.js` (matching `exports["."]`); run from source with `node bin/hm.js` (#436).

### Fixed
- Detected the unified Windows ChatGPT Desktop MSIX package (`OpenAI.Codex` carrying `app/ChatGPT.exe` / `DisplayName: ChatGPT`) as installed and updated its catalog installer to `winget install --id OpenAI.ChatGPT -e` (#456).
- Removed archived Void Editor (`app-void`) from `catalog/registry.json` and excluded `archived: true` entries from Discover recommendations while keeping passive installed-app detection (#457).
- Followed `/usr/local/bin` symlinks to OS package managers (such as `bat` to `/usr/bin/batcat`), gated standalone installers on tool availability, and limited `Install standalone copy` to harness-bundled utilities (#458).
- Showed update guidance in the status bar when pressing `u` on a bundled, OS-managed, or manual utility instead of opening a failing modal (#441, #442).
- Redacted symlink target paths in Doctor identical-file diff previews (#433).
- Accepted `hm rules sync --source <absolute-path>` inside symlinked project roots while still refusing targets that resolve outside the project root (#429).
- Kept the Welcome and What's New card title, intro, and action hints intact at `60x18` and shorter viewports (#437).
- Retried transient Windows `EPERM`/`EBUSY`/`EACCES` lock errors in `src/activity-log.js` (up to 3 s) to reduce dropped log entries under parallel contention (#475).

### Security
- Annotated all remaining subprocess and disk-write modules in `docs/trust-index.md` (179 entrypoints) and enforced coverage in `npm run trust:check` (#466).
- Restricted `hm mcp-server --allow-write` to `hm_backup_create` and Tier 1 `hm_doctor_fix` with mandatory pre-mutation backups and secret redaction (#405).

### Internal
- Extracted `src/cli/dispatch.js` and `src/cli/command-loaders.js`, cutting `bin/hm.js` from 497 to 243 lines (#465).
- Eliminated Windows `EBUSY` temp-directory teardown flakes across tests (`test/helpers/rm-temp.js`) and stabilized POSIX PTY smoke waits (#475).
- Added a 4-job PR matrix with `CI Gate`, 2-shard Windows tests, Node 24 LTS coverage on `main`, and live `cli:matrix`, `smoke:remote`, and `e2e:live` gates on `main` pushes and release builds (#424, #468, #469).
- Wired automated issue-hygiene spam defense, zero-secret GitHub Models triage, and automatic `outcome: shipped` labeling on closed issues (#449, #487).
- Extracted shared `partitionWslPathDirs`, `src/app-version.js`, and `src/runtime-lifecycle.js` helpers (#260, #269).

## [2.10.0] - 2026-12-09
This release adds `hm launch` with terminal multiplexer support, a read-only `hm mcp-server`, the `hm.json` project manifest, `AGENTS.md` and MCP sync, `--plain` and `--quiet` output modes, a programmatic ESM API, and Windows portable ZIP and WinGet packaging.

### Highlights
- **Launch agents into your multiplexer:** `hm launch <agent>` runs a health check, then opens the agent in a `rex`, `tmux`, or `herdr` split, window, or session, and `hm ps` and the TUI `M` modal list live agent panes you can jump to or peek at (#294).
- **`hm.json` project manifest:** Declare the CLIs, MCP servers, instruction files, and instruction size limits a repository expects, and `hm doctor` reports what is missing (#298).
- **Sync rules and MCP servers across CLIs:** `hm rules sync` copies a canonical `AGENTS.md` to each CLI's instruction file, and `hm mcp sync` copies MCP server definitions between JSON configs and Codex TOML (#289).
- **`hm mcp-server`:** A read-only stdio MCP server gives any MCP client secret-redacted status, Doctor, ecosystem, Discover, process, and backup data (#285).
- **Output for scripts:** `--plain` prints tab-separated records, `-q`/`--quiet` silences informational output, and a programmatic ESM API exposes the same scans to Node.js (#232, #275).
- **Windows portable ZIP and WinGet:** Tagged releases attach `x64` and `arm64` ZIPs with a native `hm.exe` launcher and render WinGet manifests from the published checksums (#253).

### Added
- `hm launch <agent>` with `--split`, `--window`, `--session`, `--cwd`, `--dry-run`, and `--json`, using `rex`, `tmux`, or `herdr` when one is active and Windows Terminal (`wt`) as a fallback (#294).
- Live agent panes in `hm ps` and the Live Processes & Memory modal (`M`), where `f` jumps to a pane and `p` shows its redacted output (#294).
- Side-by-side `[a]` Ask Agent handoff in a multiplexer split when `hm` runs inside `rex`, `tmux`, or `herdr` (#294).
- `hm mcp-server`, a zero-dependency JSON-RPC 2.0 stdio MCP server with the tools `hm_status`, `hm_doctor`, `hm_ecosystem`, `hm_discover`, `hm_ps`, and `hm_backups_list` (#285).
- Optional `hm.json` project manifest (`harnesses`, `mcp`, `instructions`, `rules`), found from the working directory up to the git root and checked by `hm doctor` and `hm doctor --project` (#298).
- `hm rules --effective`, which lists the winning and shadowed instruction files for each Tier 1 CLI and GitHub Copilot (#298).
- `hm rules sync` and `hm mcp sync` with `--source`, `--targets`, `--on-drift <keep-local|pull|overwrite>`, `--dry-run`, and `--yes`; both back up a file before they change it (#289).
- `--plain` on list commands for stable, uncolored, tab-separated output with one record per line, and global `-q`/`--quiet` (#232).
- Root `--help` grouped by workflow with docs and issue links, plus "Did you mean" suggestions for mistyped commands and flags (#231).
- Programmatic ESM API (`harness-mgr`, `harness-mgr/contracts`) with `AbortSignal`/`timeoutMs` support and versioned `--json` schemas, documented in `docs/api.md` (#275).
- `[manual]` badge, redacted file preview (`v`), and `[a]` Ask Agent handoff for the 10 Doctor finding kinds that need a manual fix (#280).
- Windows portable ZIP release assets (`x64`, `arm64`) with a native `hm.exe` launcher, and WinGet manifests for `OoklaArielRide.HarnessManager` (#253).
- Superlogical Rex server (`rex-server`) detection next to the desktop app or as a headless install, with its RAM shown in `hm ps` and the `M` modal (#273).
- Discover lists every utility that `hm` itself uses, and the TUI offers to install one when it is missing (#361).
- Confirm-gated `hm doctor --fix hm-shadowed` fixer that lets you choose which `hm` install to keep and removes the copies that shadow it on `PATH` (#362).
- Detection of npm `allowScripts` blocking a postinstall script on a successful update, with a confirmed approve-and-rebuild action (#363).

### Changed
- Doctor and Ecosystem tables have column gutters, Discover search ranks exact ID, name, and alias matches first, and Inspector descriptions fit the available height (#368, #369, #370).
- On narrow terminals (60x18) the tab strip compacts or scrolls so the active tab stays visible, and the toast no longer covers the Inspector (#371).
- The Simple View Doctor chip and the header and footer update counts now read unambiguously (#372).
- Diff and text previews (`v`) highlight changed spans inline, dim zero counters, call out identical files, and style Markdown headings and YAML keys (#258).
- Streaming output repaints at most every 24 ms and reuses list data between frames, so long installs and updates stay responsive (#270).
- CLI output uses ASCII glyphs under `--ascii` or when piped, and `stderr` colors follow the `stderr` stream's own color policy (#331).

### Fixed
- `hm remote <unknown>` exits `2` before it looks for a session (#376).
- `hm <cmd> --help` no longer truncates long flags, and `hm help --help`, Global Options, and `man hm` agree (#377, #378).
- `hm backup` reports a concurrent lock separately from a symlinked or invalid lockfile (#379).
- `hm remote screen` keeps TUI borders aligned after it redacts home paths, and the first HTTP connect retries `ECONNREFUSED` after a WSL or remote spawn (#364, #366).
- Skill source labels no longer repeat a scope, as in `Workspace, Workspace` (#365).
- `hm refresh` no longer exits `1` on the Factory Droid version check, and `--json` names the harnesses that failed (#380).
- A `PATH` fix already saved to the Windows Registry or a POSIX rc file no longer reappears before the shell restarts (#381).
- Locked `.old` binaries on Windows (`EPERM`/`EBUSY`) are skipped with a clear message instead of a raw permission error (#382).
- `hm self-update` and the installer handle `EEXIST` when the npm global prefix overlaps a standalone install in `~/.local` (#367).
- Linux utilities installed by the OS package manager show their real source (`apt`, `dnf`, `pacman`, `apk`, `snap`, and others), and the Actions menu leads with the exact update command (#422).
- Outdated utilities that `hm` cannot update show `manual`, `jq` no longer shows `via app`, and Homebrew and Scoop utilities update with `brew upgrade` and `scoop update` (#422).

### Security
- `hm mcp sync` refuses to copy plaintext secrets and keeps `${ENV_VAR}` references as they are (#289).
- `hm mcp-server` exposes read-only tools, redacts secrets in every result, and caps messages at 1 MiB (#285).
- Multiplexer launches run with `shell: false` and validated arguments, and pane peeks are redacted (#294).

### Internal
- Split `src/doctor.js` into modules under `src/doctor/` behind an unchanged barrel, split the TUI action and keypress closures into per-domain controllers, and removed eight unused exports (#271).
- Added the `hm remote` TUI smoke suite, the CLI option and doc conformance matrix, and an opt-in mutating E2E suite (#276, #373, #374).
- Generated `docs/trust-index.md` from JSDoc `@feature`/`@boundary` annotations and check it in CI (#306).
- The pre-commit hook scans each raw blob in its own Gitleaks process, which removes an intermittent false positive (#387).
- Wired the reusable issue-hygiene workflow and pinned the triage action SHA (#389).
- Fixed Windows CI flakes: backup `EBUSY` teardown order, PowerShell 5.1 and `dotnet` compile timeouts, and V8 coverage JSON truncation on Node 20 (#397, #410, #431).
- Added a distro container matrix that checks package-manager attribution on Debian, Fedora, Rocky, openSUSE, Arch, and Alpine (#422).

## [2.9.1] - 2026-12-08

This release adds opt-in debug remote control (local IPC, authenticated loopback/LAN HTTP(S), and headless virtual-TTY spawn), a transparent opt-outable Environment GUID and OS/Node system snapshot, standalone `hm bug-report` and `hm doctor --bug-report` commands, broader TUI bug-report and diagnostics entry points, and 20 post-2.9.0 reliability fixes across Doctor, live probes, project CI audits, scanner classification, and the TUI.

### Highlights
- **Opt-in debug remote control (`hm --remote-control` / `hm remote`):** Inspect and drive live `hm` TUI instances locally over Unix sockets or Windows named pipes, headlessly via `hm remote spawn`, or across a private network over authenticated HTTP(S) (`--remote-lan`, `--remote-listen`, `--remote-tls-cert`/`--remote-tls-key`, `--remote-readonly`) with timing-safe 256-bit bearer auth, Origin CSRF checks, auth rate limiting, and a visible TUI `REMOTE` header badge (#335).
- **Transparent Environment GUID and OS/runtime diagnostics:** Persists a random, non-hardware-derived UUIDv4 (`environmentId`) per `hm` environment alongside clear OS family/release, Node/V8, CPU/RAM, and terminal metadata in diagnostics and remote info, with full opt-out controls (`hm config env-id`, `hm config share-env-id off`, `hm config system-info off`, and TUI Preferences) (#274, #336).
- **Send diagnostics and create issues from more places:** Added standalone `hm bug-report` (`--open`, `--gh`, `--save`, `--json`, `--title`, `--description`, `--no-diagnostics`), `hm doctor --bug-report`, `hm remote bug-report`, TUI `Ctrl+B` / `!` global shortcuts, `[B]` in Notices, Text/Diff previews, and Help, Action Menu entries across all tabs, and a live `[D]` full-diagnostics toggle in the Bug Report modal (#274, #336).
- **Doctor, live probe, project CI, and scanner hardening:** Fixed destructive confirm defaults, Gemini `~/.gemini/tmp` retention safety, offline Windows drive PATH protection, strict backup aborts on binary/workspace/large targets, live MCP/OAuth false errors and disabled/unapproved project server guards, `--project --ci` git isolation and GitHub annotation paths, and Homebrew version-manager/pnpm classification (#338, #339, #340, #341, #342, #343, #344, #345, #346, #347, #348, #349, #350, #351, #352, #353, #354, #355, #356).

### Added
- Opt-in local IPC, authenticated loopback/LAN HTTP(S), and virtual-TTY headless remote control (`src/remote/{protocol,server,client,headless}.js`, `src/cli/remote.js`) supporting `sessions`, `spawn`, `info`, `screen`, `state`, `diagnostics`, `bug-report`, `key`/`keys`, `type`/`paste`, `mouse`, `action`, `wait`, `watch`, and `quit` (#335).
- Shared secret-redacted diagnostic bundle collector (`src/diagnostics.js`) and standalone `hm bug-report` CLI (`src/cli/bug-report.js`, aliases `bug`, `diagnostics`) with read-only preview by default, `--save <path>`, `--open`, `--gh`, `--yes`, and `--json` (#274).
- Persistent random UUIDv4 `environmentId` and opt-outable `shareEnvironmentId` / `shareSystemInfo` preferences across `config.json`, `hm config` (`env-id`, `share-env-id`, `system-info`), and TUI Preferences (#274, #336).
- `hm doctor --bug-report` (`--open`, `--gh`, `--save`, `--json`) and fatal CLI error guidance pointing to `hm bug-report --open` (#336).
- TUI bug-report and diagnostics entry points: global `Ctrl+B` / `!`, `[B]` in Notices (`N`), Text/Diff previews, and Help (`?`), "Report issue / Send diagnostics" in Action Menus across all tabs, Command Palette "Send Full Diagnostics", and a live `[D]` diagnostics toggle in the Bug Report preview modal (#336).

### Changed
- Unlocked direct `[G]` (`gh issue create`) submission in the TUI Bug Report modal for `doctor`, `notice`, and `preview` contexts, and for `general` drafts once a description is edited (`[E]`) or full diagnostics are attached (`[D]`) (#336).
- Added a visible `[REMOTE]` / `[REMOTE RO]` / `[REMOTE LAN]` TUI header badge and Command Palette `Remote Control Connection Info` modal whenever remote control is active (#335).

### Fixed
- Defaulted TUI Doctor fix confirms that delete files (`cache-bloat`, `artifact`, `stale-lock`, and fix-all bundles containing them) to Cancel with `destructive: true` regardless of fix tier (#338).
- Protected Gemini `~/.gemini/tmp` saved chat checkpoints (`checkpoint-*.json`), `logs.json`, and `shell_history` from `state-bloat` pruning (#339).
- Preserved Windows User `PATH` entries on offline or unmounted drives during `hm doctor --fix path-hygiene` (#340).
- Prevented `hm doctor --fix` aborts caused by strict pre-mutation backups on store-cap-exceeding `state-bloat` prunes, binary files in skills or state dirs, workspace targets outside home, and untrusted extra skill copies (#341).
- Fixed `hm doctor --fix` reporting success without clearing diagnostics for Claude `cache-bloat` retention dirs, Homebrew symlink `add-to-PATH` targets, and trailing Windows backslashes in TOML strings (#342).
- Hardened `hm doctor --project --ci` against silent PASS under isolated `git` config (`safe.directory`), surfaced git-to-JS `.gitignore` fallbacks and truncated/skipped `@import` warnings, honoured global git excludes in local Doctor while supporting scoped nested `.gitignore` and `.git/info/exclude` in fallback mode, and emitted git-root-relative paths in `--format github` annotations (#343, #344, #345).
- Preserved `hmInstall`, `liveProbes`, and new diagnostic kinds across TUI Doctor worker merges and unified `KIND_RANK`/category filters in `src/doctor.js`, while making copied Doctor reports wait for superseding scans or warn when incomplete (#346).
- Eliminated `hm doctor --live` false errors on OAuth 401/403 endpoints, refreshable OAuth tokens, legacy SSE servers, `${VAR:-default}` env refs, per-server tool filters, and fatal JSON-RPC aborts; raised the `~/.claude.json` cap to 16 MiB with JSONC support and root/above-home `cwd` handling; and stopped probing disabled Gemini or unapproved project MCP servers (#347, #348, #349).
- Fixed scanner install classification for Homebrew-installed version managers (`volta`, `mise`, `asdf`), pnpm virtual store symlinks, and missing/unreadable local `package.json` manifests (#350).
- Marked capped or unscanned disk footprints (`>= X` / `unscanned`) across the TUI, CLI, and Doctor cache-bloat checks so cache actions remain available when entry caps are hit (#351).
- Preserved ancestor rule files and custom `CODEX_HOME` paths in `hm rules --budget` (#354).
- Prevented `hm doctor --project` from reading `<configDir>/themes` at module load while validating `--theme` and honouring explicit icon flags on the fast path (#355).
- Handled batched single-character + Enter (`x\r`) input cleanly in the TUI Bug Report description editor instead of treating it as a multiline paste (#356).

### Security
- Kept remote control strictly disabled by default; required timing-safe 256-bit bearer auth on all endpoints (zero unauthenticated info disclosure), required TLS on non-loopback LAN binds unless `--remote-allow-insecure-lan` is explicitly set, rejected browser `Origin` headers, enforced failed-auth rate limits and 64 KiB per-message caps, supported `--remote-readonly`, and scrubbed all exported screen, state, event, and diagnostic payloads through `redactSensitiveOutput` (#335).
- Stopped `scripts/install.sh` from suggesting `rm -f` for unverified symlinked `hm` binaries earlier on `PATH` (#353).

### Internal
- Made the release workflow `homebrew-bump` job wait for `post-release-verify` before publishing Homebrew tap bumps (#352).
- Updated `.github/PULL_REQUEST_TEMPLATE.md` so every checklist item can be ticked cleanly before merge (#358).

## [2.9.0] - 2026-12-08

This release adds a 3-tier Doctor fix engine, opt-in live MCP and auth health probes, fast repo-only CI diagnostics, platform-scoped Discovery, Homebrew tap publishing, non-blocking background Doctor and Backup I/O, and broad TUI and CLI reliability fixes.

### Highlights
- **3-tier Doctor fix engine (`hm doctor --fix`):** Tags every host diagnostic with `safe-auto` (`[auto]`), `confirm-with-diff` (`[diff]`), or `manual-guided` (`[guide]`), runs safe-auto fixes non-interactively (`--safe-only`, `--dry-run`), and previews redacted diffs with pre-mutation backups for Windows MCP/TOML fixes, skill symlink dedupe, and backup-eligible `state-bloat` files (excluded extensions, files `> 2 MiB`, and Codex turn-diff refs are recorded in a prune manifest without content snapshots) (#278, #279).
- **Opt-in live MCP & auth probes (`hm doctor --live`):** Performs stdio and Streamable HTTP/SSE JSON-RPC handshakes to verify MCP servers and estimate tool context tokens, plus read-only Tier-1 auth liveness checks, with workspace MCP servers gated behind `--allow-workspace-mcp` (#292).
- **Repo-only CI audit & startup rules budget:** Added `hm doctor --project --ci [--cwd <dir>] [--format text|json|github] [--strict]` to audit the selected directory/repo root while skipping separate global, WSL, and network scans (run from the checkout or pass `--cwd <dir>`), expanded agentic dotfile coverage, `.gitignore` leak checks, and `hm rules --budget` (#288, #293).
- **Platform-scoped Discovery & Homebrew tap:** Scoped all 113 Discover entries and 18 built-in harnesses to the active OS/WSL runtime (`hm install` exits `1` with a `"not supported on"` stderr diagnostic on incompatible platforms), added explicit Tier-1/Tier-2 support metadata with package-manager-first upgrade routing, and shipped automated Homebrew tap formula generation (`brew install ookla-ariel-ride/tap/harness-mgr`) (#252, #297, #313, #319).
- **TUI reliability & non-blocking I/O:** Offloaded Doctor scans and disk footprints off the main thread, eliminated blocking Backup lock waits, fixed blank upgrade Log Modals with outcome banners, unified modal z-order with Cancel-default destructive confirms, surfaced Doctor alerts in Simple View, and auto-filled/editable Bug Report descriptions (#261, #267, #291, #296, #312, #314).

### Added
- Automated Homebrew tap formula generator (`scripts/generate-homebrew-formula.mjs`, `packaging/homebrew/harness-mgr.rb`), release workflow tap bump, and Homebrew Cellar install-mode detection (#252).
- Shadowed `hm` `PATH` detection (with single-line cleanup commands that keep `config.json` intact) in `hm doctor` and installers, plus cloud-synced git checkout warnings (OneDrive, Dropbox, iCloud, Google Drive) in `hm doctor` (#256).
- Canonical `fixTier` metadata (`safe-auto`, `confirm-with-diff`, `manual-guided`) across host Doctor findings, `summary.byTier` in host `hm doctor --json`, and unified `hm doctor --fix [kind] [--safe-only] [-n|--dry-run] [-y|--yes] [--no-input] [--json]` covering 9 Tier 1 auto-fixers and 6 Tier 2 confirm-with-diff fixers (#278, #279).
- Expanded agentic dotfile discovery (`.cursor/rules/*.mdc`, deprecated `.cursorrules`, `.github/copilot-instructions.md`, `.windsurfrules`, `.clinerules`, `*.local.md`, `.claude/settings.local.json`), `hm rules --budget` startup token audit, `.gitignore` secret/local-file leak detection, and repo-only `hm doctor --project --ci [--cwd <dir>] [--format text|json|github] [--strict]` (#288, #293).
- Opt-in `hm doctor --live [--allow-workspace-mcp]` JSON-RPC MCP handshakes (sending NDJSON requests and accepting NDJSON or `Content-Length`-framed stdio responses, plus Streamable HTTP/SSE), tool-schema context-token estimation, and read-only Tier-1 auth health probes (#292).
- Explicit Tier-1 (`claude`, `codex`, `opencode`, `gemini`, `cursor`) vs Tier-2 support metadata (`tier: 1 | 2` in `hm status --json`) and package-manager-first upgrade routing for Scoop, WinGet, Homebrew, npm, pnpm, Volta, Bun, nvm, fnm, OpenCode 1.x -> 2.x, and Codex CLI (#297, #313).
- Clickable and keyboard-accessible (`3`) Doctor finding badge in Simple View plus a `U update all (N)` footer hint on the `Installed` tab (#296, #312).
- Auto-filled, secret-redacted Bug Report `### Description` and inline `[E]` description editing before sending (#314).
- Unified Preferences session-override badges and live reload, persistent `networkTimeout` (`hm config timeout`), all 8 `ui.*` CLI setters with value-aware shell completions, and `HM_THEME` fallback (#305).

### Changed
- Added schema-validated `platforms` (`win32`, `darwin`, `linux`, `wsl`) to all 113 `catalog/registry.json` entries and 18 `HARNESS_CATALOG` entries so Discover only lists compatible tools for the active environment (excluding Windows GUI apps in WSL) and `hm install` exits `1` with a `"not supported on"` stderr error on incompatible platforms (#319).
- Unified modal z-order (`MODAL_PRECEDENCE`), defaulted destructive Confirm modals to Cancel, added `c` Copy and `X`/`Delete` Clear in Activity & Notices, enabled `q` on Welcome/Confirm/Modal dialogs, and made Processes, Dedupe, and Theme modals scrollable (#261).
- Tightened narrow-terminal (`COLUMNS=60`) wrapping, stderr color policy, ASCII glyph fallbacks, semantic Doctor badges, `hm --help` option listings, and `hm completion` flag completions after the pre-release CLI and TUI audit (#330).

### Fixed
- Preserved streaming Log Modal output when child tools emit `\r\x1b[2K` spinner clears, and added a completion outcome banner with version deltas, an outcome toast, and an entry in Activity & Notices (`N`) (#291).
- Distinguished valid skill symlinks and junctions from physical duplicate copies so symlinked skills are not flagged as duplicates or deleted, while flagging dangling or circular symlinks as Doctor errors (#257).
- Offloaded filesystem-bound Doctor scans to `src/doctor-worker.js` with generation cancellation, switched disk footprints to single-pass capped async traversal, and replaced synchronous Backup lock waits (`Atomics.wait`) with async lock acquisition, async snapshot diffs, and cooperative restore draining on exit (#267).

### Security
- Kept `hm doctor --live` strictly opt-in, gated workspace-scoped MCP server execution behind `--allow-workspace-mcp`, and sanitized untrusted text and diff previews before terminal rendering (#292, #330).

### Internal
- Consolidated shared subprocess capture (`src/subprocess.js`), secret redaction (`src/redaction.js`), atomic filesystem helpers (`src/fs-safe.js`), MCP transport grouping, and `path.delimiter`-safe dedupe cleanup (#268).

## [2.8.1] - 2026-12-08

This patch release fixes `.github/workflows/release.yml` so automated npm OIDC Trusted Publishing passes an absolute tarball path to `npm publish --provenance` instead of a bare relative `dist/` path.

### Fixed
- Passed `${PWD}/${TARBALL_PATH}` to `npm publish --provenance --access public` in `.github/workflows/release.yml` so `npm-package-arg` treats the packed archive as a local file rather than a `github:dist/...` shorthand (#251).

## [2.8.0] - 2026-12-08

This release hardens `hm` for scripts, pipelines, and corporate networks with configurable timeouts and HTTP(S) proxies, consistent `--no-input` and confirmation guards, per-stream TTY color policy, `COLUMNS`-aware tables, a generated `hm(1)` man page, persistent Appearance preferences, npm OIDC Trusted Publishing, and a pre-build config-parity gate.

### Highlights
- **Non-interactive safety and confirmation guards:** Added global `--no-input`, `-n` short alias for `--dry-run` (`dedupe`, `clean`, `backup restore`, `wsl --shutdown`/`--stop`), and interactive `[y/N]` confirmation with `--yes`/`-y` across `wsl --shutdown`, bare `wsl --stop`, `clean --purge`/`--all`, `dedupe`, `config reset`/`purge`, and `backup restore`/`delete` (#230).
- **Timeouts and proxy networking:** Added `--timeout` / `HM_TIMEOUT` and zero-dependency `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, and `NO_PROXY` support (including HTTPS `CONNECT` tunnels) across built-in HTTP(S) requests in `src/net.js` (#237).
- **Per-stream color, off-TTY ASCII, and persistent Appearance prefs:** Independent `stdout`/`stderr` color policy (`HM_NO_COLOR`, `--json` suppression, automatic off-TTY ASCII icons) plus persistent `No-Color Mode` and `Taskbar Progress (OSC 9;4)` toggles in Preferences and `hm config` (#229, #235, #303).
- **Responsive tables, `hm(1)` man page, and streamlined docs:** `COLUMNS`-aware CLI tables, generated `man/hm.1`, a lean `README.md` with `npx harness-mgr doctor`, and focused guides under `docs/` (#239, #281).
- **npm OIDC Trusted Publishing & pre-build parity gate:** Automated npm publishing with Sigstore provenance, hardened release verification (`npm run release:check`), and a static pre-build Config/Preferences/CLI/Docs parity check (#250, #251, #304).

### Added
- Global `--no-input` flag (disabling prompts, paging, TUI launch, and Git credential prompts), `-n` alias for `--dry-run` (including previewing named `hm wsl --stop <distro>`), and interactive TTY `[y/N]` confirmation guards on `hm wsl --shutdown`, bare `hm wsl --stop`, and `hm clean --purge`/`--all` (#230).
- Zero-dependency `src/net.js` networking layer supporting `--timeout` / `HM_TIMEOUT` and `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY` with HTTPS `CONNECT` tunneling (#237).
- Immediate (`<100ms`) TTY-only `stderr` progress spinner (`src/cli/progress.js`) for slow CLI scans, suppressed cleanly off-TTY and under `--json` (#236).
- Centralized `CliError` exit-code mapping (`0`, `1`, `2`, `130`), standard `DEBUG` filter support, async TTY `PAGER` / `--no-pager` paging, and exit-`2` usage hints on omitted required arguments (#233, #234).
- `COLUMNS`-aware CLI table layout (`src/cli/layout.js`) and generated `man/hm.1` man page (`npm run man:generate`, `npm run man:check`, installed by `scripts/install.sh`) (#239).
- Persistent `noColor` (`hm config no-color <on|off>`, `hm config color <auto|off>`) and `oscProgress` (`hm config osc-progress <on|off>`) settings in `config.json` and TUI Preferences -> `Appearance` with live toggle and strict CLI/env override precedence (#303).
- `hm config bug-report <on|off>`, canonical camelCase CLI config aliases, `updateOverrides` count summary in `hm config show`, and deterministic pre-build Config/Preferences/CLI/Docs parity verification in `scripts/check-release.mjs` (#304).
- Focused reference guides under `docs/cli-reference.md`, `docs/tui-guide.md`, and `docs/configuration.md`, plus npm migration instructions in `README.md` (#281).

### Changed
- Enforced 6-tier per-stream TTY color policy (`--json` suppresses `stdout` color even under `FORCE_COLOR`, `HM_NO_COLOR` disables ANSI, and off-TTY / `TERM=dumb` switches icons to ASCII automatically) (#229, #235).
- Streamlined `README.md` around `npx harness-mgr doctor`, `npm install -g harness-mgr`, and `hm status`, moving deep reference tables into `docs/` and screenshots into `docs/images/` (#263, #281).
- Updated `package.json` metadata (`bin`, `man`, `repository.url`, `description`, `keywords`) for warning-free npm OIDC Trusted Publishing (#251).

### Fixed
- Routed bare `hm --json` directly to `cmdStatus` even on an interactive TTY instead of launching the TUI and dropping `--json` (#304).
- Added best-effort pre-mutation backup (`createPreMutationBackup`) to TUI `Reset All Settings` to match `hm config reset`, reverted live theme preview when saving fails, normalized `ignoredHarnesses` case-insensitively, and fixed Preferences copy (`ignored` and `reveal config.json`) (#304).

### Security
- Redacted embedded userinfo, query strings, and fragments from `registryUrl` in `hm config show`, `hm config show --json`, human `hm config registry <url>`, and OSC-8 terminal links (#304).

### Internal
- Hardened `.github/workflows/release.yml` (verified Gitleaks 8.30.1, pinned Oxlint/tsc, coverage gate, pre-publish tarball install smoke test, curated `CHANGELOG.md` notes via `scripts/extract-release-notes.mjs`, advisory sign-off gate, milestone auto-close, 3-OS post-release verification) and added `npm run release:check` (#250).
- Hardened `.gitignore` against build/coverage/OS junk (`dist/`, `package-lock.json`, `*.tsbuildinfo`, `*.lcov`, `desktop.ini`, `*Zone.Identifier`) and relocated screenshots to `docs/images/` (#263).

## [2.7.0] - 2026-12-08

This release completes the rename to `harness-mgr`, adds zero-dependency local CAS backups and in-place release/npm self-updates, and expands `hm doctor` with cross-harness hygiene and secret checks.

> [!IMPORTANT]
> **Package & repository rename (`harness-manager` -> `harness-mgr`):** Existing config, cache, theme, registry-cache, and backup directories under `harness-manager` migrate automatically on first run without deleting legacy data. The `hm` CLI command is unchanged; global `npm` users should install `harness-mgr` (never `harness-manager`).

### Highlights
- **Local CAS backups & recovery:** Content-addressable snapshots under `<configDir>/backups/` with automatic pre-mutation undo points, `hm backup`, and a TUI Backups & Restore modal with redacted diffs (#199).
- **In-place self-update everywhere:** `hm self-update` now updates release-installer archives and global `npm` installs in place alongside git checkouts, with GitHub redirect fallback on API rate limits (#212).
- **Expanded `hm doctor` hygiene suite:** Audits instruction shadowing, auth/MCP/hook conflicts, multi-GB state bloat, plaintext secrets, risky approvals, and POSIX `0600` credential permissions (#152, #155, #156, #157, #158, #159).
- **In-app redacted bug reports:** Scrollable preview modal collecting secret-redacted diagnostics for browser or `github.com`-pinned `gh` issue submission (#206).

### Added
- Built-in local CAS backup store (`src/backup.js`, `HM_BACKUP_DIR` override, `0600` manifests, strict credential/binary exclusion), `hm backup [create|list|show|diff|restore|export|delete|prune]`, and TUI restore modal (#199).
- Secret-redacted in-app Bug Report collector (`src/tui/bug-report.js`) with preview modal and `bugReportEnabled` opt-out setting (#206).
- Cross-harness `hm doctor` rules/instruction hygiene (`CLAUDE.md` vs `AGENTS.md`, diverged siblings, Codex 32 KiB / Claude caps, `@import`, dangling symlinks, collapsed Markdown, `SKILL.md` frontmatter) (#152).
- `hm doctor` checks for auth/base-URL conflicts, Windows MCP `npx`/`cmd` quoting and Codex TOML escaping, hook timeouts/CRLF shebangs, multi-GB state bloat, project config syntax, plaintext secrets, risky approvals, and POSIX `0600` credential permissions (#155, #156, #157, #158, #159).
- Bundled vs standalone utility detection, `uv-receipt.json` verification for standalone `uv self update`, and TUI parent-harness repair / checkout-isolated standalone install actions (#213).
- In-place `hm self-update` support for release-installer archives and global `npm` installs with release redirect fallback (#212).
- TUI horizontal pill-bar windowing (`‹`/`›` overflow controls), improved Windows WSL discoverability, and wrapped Inspector `archNote` details (#215, #216).

### Changed
- Completed the rename from `harness-manager` to `harness-mgr` across repo URLs, User-Agents, WinGet manifests, and installers (`~/.local/share/harness-mgr/app`, `%LOCALAPPDATA%\harness-mgr\app`), with safe automatic migration from legacy directories (#207).
- Added copy-pasteable, marker-verified uninstall instructions for Windows, Linux/macOS/WSL, `npm`, and WinGet in `README.md` (#238).

### Fixed
- Disabled ANSI escapes and fell back cleanly from the TUI to plain `hm status` under `TERM=dumb`, with uniform `AbortSignal` CLI `SIGINT`/`SIGTERM` cancellation, process-group teardown, and protected swap deferral (#150).
- Added Ghostty, Superlogical Rex, and ChatGPT Desktop to the 24-app catalog (113 Discover entries), excluded the `claude-code` URL handler false positive, honored XDG `Hidden=true`, and propagated `archNote` (#214).

### Internal
- Modularized `bin/hm.js`, `src/ecosystem.js`, and `src/tui.js` into `src/cli/*` (8 modules), `src/ecosystem/*` (7 modules), and `src/tui/*` (19 modules), deduplicating shared probe, path, scroll, and diff helpers (#148, #168, #178).
- Added zero-dependency Oxlint linting (`HM_REQUIRE_OXLINT=1 npm run lint`), JSDoc `@typedef` contracts (`src/types.js`), and `tsc` `checkJs` verification (`npm run typecheck`) (#149, #222).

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

[Unreleased]: https://github.com/littledog-inds/harness-mgr/compare/v3.0.0...HEAD
[3.0.0]: https://github.com/littledog-inds/harness-mgr/compare/v2.18.0...v3.0.0
[2.18.0]: https://github.com/littledog-inds/harness-mgr/compare/v2.17.2...v2.18.0
[2.17.2]: https://github.com/littledog-inds/harness-mgr/compare/v2.17.1...v2.17.2
[2.17.1]: https://github.com/littledog-inds/harness-mgr/compare/v2.16.2...v2.17.1
[2.16.2]: https://github.com/littledog-inds/harness-mgr/compare/v2.15.0...v2.16.2
[2.15.0]: https://github.com/littledog-inds/harness-mgr/compare/v2.14.1...v2.15.0
[2.14.1]: https://github.com/littledog-inds/harness-mgr/compare/v2.13.0...v2.14.1
[2.13.0]: https://github.com/littledog-inds/harness-mgr/compare/v2.12.0...v2.13.0
[2.12.0]: https://github.com/littledog-inds/harness-mgr/compare/v2.11.0...v2.12.0
[2.11.0]: https://github.com/littledog-inds/harness-mgr/compare/v2.10.0...v2.11.0
[2.10.0]: https://github.com/littledog-inds/harness-mgr/compare/v2.9.1...v2.10.0
[2.9.1]: https://github.com/littledog-inds/harness-mgr/compare/v2.9.0...v2.9.1
[2.9.0]: https://github.com/littledog-inds/harness-mgr/compare/v2.8.1...v2.9.0
[2.8.1]: https://github.com/littledog-inds/harness-mgr/compare/v2.8.0...v2.8.1
[2.8.0]: https://github.com/littledog-inds/harness-mgr/compare/v2.7.0...v2.8.0
[2.7.0]: https://github.com/littledog-inds/harness-mgr/compare/v2.6.1...v2.7.0
[2.6.1]: https://github.com/littledog-inds/harness-mgr/compare/v2.6.0...v2.6.1
[2.6.0]: https://github.com/littledog-inds/harness-mgr/compare/v2.5.0...v2.6.0
[2.5.0]: https://github.com/littledog-inds/harness-mgr/compare/v2.4.0...v2.5.0
[2.4.0]: https://github.com/littledog-inds/harness-mgr/compare/v2.3.0...v2.4.0
[2.3.0]: https://github.com/littledog-inds/harness-mgr/compare/v2.2.0...v2.3.0
[2.2.0]: https://github.com/littledog-inds/harness-mgr/compare/v2.1.0...v2.2.0
[2.1.0]: https://github.com/littledog-inds/harness-mgr/compare/v2.0.0...v2.1.0
[2.0.0]: https://github.com/littledog-inds/harness-mgr/compare/v1.0.0...v2.0.0
[1.0.0]: https://github.com/littledog-inds/harness-mgr/releases/tag/v1.0.0
