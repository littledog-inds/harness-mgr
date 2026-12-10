<!-- Generated deterministically by scripts/generate-trust-index.mjs — do not edit manually. -->
<!-- Regenerate: npm run trust:generate | Verify: npm run trust:check -->

# Trust & Security-Boundary Code Index

This index maps every JSDoc-annotated security-boundary entrypoint across `bin/` and `src/` to its exact file and line number. CI verifies that this file stays synchronized with the codebase via `npm run trust:check`.

## Summary

- **Annotated entrypoints:** 181 across 52 source files and 8 active domains
- **Schema domains:** 9 (`network`, `subprocess`, `secret-redaction`, `backup-store`, `config-writes`, `wsl-probe`, `self-update`, `remote-control`, `telemetry`)
- **Verification command:** `npm run trust:check` (regenerate after boundary edits with `npm run trust:generate`)

| Domain | Entrypoints | Files | Scope |
| --- | ---: | ---: | --- |
| [`network`](#network) | 15 | 8 | Outbound HTTP(S) requests, proxy/NO_PROXY routing, remote registry fetches, and API metadata probes. |
| [`subprocess`](#subprocess) | 55 | 27 | Shell-free child process spawning, process-tree teardown, live streaming commands, and browser/CLI launchers. |
| [`secret-redaction`](#secret-redaction) | 16 | 8 | Single-pass scrubbing of credentials, PEM private keys, JWTs, URLs, auth headers, and config diff secrets. |
| [`backup-store`](#backup-store) | 7 | 3 | Content-addressable config snapshots, auth-file exclusions, atomic restores, deletion, and local exports. |
| [`config-writes`](#config-writes) | 63 | 23 | Atomic file persistence, config.json mutations, symlink-safe remediation writes, and controlled cleanup. |
| [`wsl-probe`](#wsl-probe) | 10 | 4 | Read-only WSL distro enumeration, batched Linux inventory probes, and explicit distro termination/shutdown. |
| [`self-update`](#self-update) | 3 | 1 | Install-mode classification, release version checks, and verified in-place upgrades for git, release, and npm installs. |
| [`remote-control`](#remote-control) | 12 | 9 | Opt-in local IPC and HTTP(S) TUI debug server, constant-time bearer auth, headless spawning, and client RPC. |
| `telemetry` | 0 | 0 | Reserved domain for future opt-in telemetry boundaries (zero runtime entrypoints in the current codebase). |

## How to Audit

1. Run `npm run trust:check` to confirm every symbol and line number below matches the current source tree.
2. Follow the relative links (`../src/...#L<line>`) to inspect each security-boundary entrypoint directly.
3. When adding or modifying code that touches outbound networking, subprocesses, secret redaction, backups, config/file writes, WSL probing, self-update, remote control, or telemetry, annotate the entrypoint with JSDoc `@feature <domain>` and `@boundary <what it reads, writes, executes, or sends>` tags and run `npm run trust:generate`.

<a id="network"></a>
## `network` — Network (15)

Outbound HTTP(S) requests, proxy/NO_PROXY routing, remote registry fetches, and API metadata probes.

| Symbol | Location | Boundary |
| --- | --- | --- |
| `runScopedRefresh` | [src/cli/refresh.js#L304](../src/cli/refresh.js#L304) | `hm refresh <id>` fetches that one install's latest upstream version; `hm refresh --local` and `hm refresh <id> --local` open no socket. |
| `probeHttpMcpServer` | [src/live-probes.js#L3597](../src/live-probes.js#L3597) | Performs opt-in HTTP/SSE JSON-RPC MCP initialize and tools/list probes with timeout enforcement and redacted error reporting. |
| `resolveProxyUrl` | [src/net.js#L618](../src/net.js#L618) | Reads HTTP(S)_PROXY/ALL_PROXY/NO_PROXY environment variables and validates http(s) proxy URLs without leaking credentials. |
| `redactProxyUrl` | [src/net.js#L632](../src/net.js#L632) | Strips embedded username/password credentials from proxy URLs fail-closed before logging or error reporting. |
| `fetchWithNetPolicy` | [src/net.js#L1842](../src/net.js#L1842) | Executes outbound HTTP(S) requests with timeout linking, proxy/NO_PROXY routing, redirect header stripping, response size caps, and error credential redaction. |
| `validateInstallAction` | [src/registry.js#L414](../src/registry.js#L414) | Validates remote registry install actions against an allowlisted package-manager grammar (npm, uv, cargo, winget, rustup, go, brew) and derives deterministic labels. |
| `validateRegistryPayload` | [src/registry.js#L605](../src/registry.js#L605) | Validates and sanitizes untrusted remote or bundled Discover registry JSON payloads, stripping ANSI/control sequences and rejecting unsafe URLs or install actions. |
| `refreshRemoteRegistry` | [src/registry.js#L1309](../src/registry.js#L1309) | Fetches remote Discover registry JSON over HTTPS-only with manual redirect checks, 512 KiB streaming byte cap, schema validation, and per-URL atomic caching. |
| `startRemoteControlServer` | [src/remote/server.js#L305](../src/remote/server.js#L305) | Starts the opt-in IPC and HTTP(S) TUI debug server with 256-bit bearer auth, Origin blocking, TLS-required LAN binds, rate limiting, 64 KiB body caps, and secret-redacted outputs. |
| `checkSelfUpdate` | [src/self-update.js#L417](../src/self-update.js#L417) | Queries npm registry or GitHub Releases (with anonymous fallback and redirect probe) for newer hm versions and caches results locally. |
| `submitBugReportViaGh` | [src/tui/bug-report.js#L1405](../src/tui/bug-report.js#L1405) | Submits a secret-redacted bug report to GitHub via gh issue create with shell: false and body piped over stdin. |
| `getGithubApiAuthHeaders` | [src/versions.js#L913](../src/versions.js#L913) | Attaches optional GITHUB_TOKEN/GH_TOKEN bearer auth strictly to https://api.github.com requests and refuses all other hosts or credentialed URLs. |
| `resolveGithubLatestReleaseRedirect` | [src/versions.js#L973](../src/versions.js#L973) | Sends unauthenticated manual-redirect HEAD/GET probes to GitHub releases/latest and parses validated semver tags from the Location header. |
| `fetchJson` | [src/versions.js#L1087](../src/versions.js#L1087) | Fetches JSON metadata from npm, PyPI, or GitHub APIs via fetchWithNetPolicy with timeout linking and 401 anonymous fallback. |
| `fetchReleaseNotes` | [src/versions.js#L1426](../src/versions.js#L1426) | Fetches latest harness release notes from GitHub Releases, npm, or PyPI and caches sanitized summaries in version-cache.json. |

<a id="subprocess"></a>
## `subprocess` — Subprocess Execution (55)

Shell-free child process spawning, process-tree teardown, live streaming commands, and browser/CLI launchers.

| Symbol | Location | Boundary |
| --- | --- | --- |
| `getHostArch` | [src/arch.js#L16](../src/arch.js#L16) | Runs a short host command to detect the true OS architecture under emulation. |
| `runDirectInteractiveSpawn` | [src/cli/launch.js#L411](../src/cli/launch.js#L411) | Spawns the chosen agent CLI interactively with shell: false and forwards AbortSignal cancellation. |
| `killWindowsProcessTree` | [src/cli/shared.js#L2808](../src/cli/shared.js#L2808) | Runs System32 taskkill.exe with shell: false to terminate a pager process tree on Windows. |
| `writePagedOutput` | [src/cli/shared.js#L2847](../src/cli/shared.js#L2847) | Spawns the user pager (PAGER or a default) with shell: false and pipes human-readable output to it. |
| `cmdWorkspace` | [src/cli/workspace.js#L158](../src/cli/workspace.js#L158) | Repo-defined layouts need explicit confirmation (prompt or `--yes`) before any pane runs; panes start only through the shell-free mux adapters. |
| `probeWindowsDesktopMeta` | [src/desktop.js#L796](../src/desktop.js#L796) | Runs one batched PowerShell query for MSIX package and executable version metadata. |
| `isLinuxZedEditorBinary` | [src/desktop.js#L1396](../src/desktop.js#L1396) | Runs a candidate zed binary with shell: false to tell the editor apart from the ZFS Event Daemon. |
| `parseInfoPlist` | [src/desktop.js#L2130](../src/desktop.js#L2130) | Runs the system plist converter with shell: false when a macOS Info.plist cannot be parsed natively. |
| `launchDesktopApp` | [src/desktop.js#L2984](../src/desktop.js#L2984) | Spawns a detected desktop app detached from the terminal with shell: false. |
| `readWindowsRegistryPathDirs` | [src/discover.js#L659](../src/discover.js#L659) | Runs reg.exe query with shell: false to read the Windows registry Path values. |
| `readWindowsUserPath` | [src/doctor-fixers.js#L1457](../src/doctor-fixers.js#L1457) | Runs PowerShell with shell: false to read the Windows user PATH. |
| `createDefaultWinUserPathAdapter` | [src/doctor-fixers.js#L1479](../src/doctor-fixers.js#L1479) | Runs PowerShell with shell: false to read or write the Windows user PATH. |
| `runGitUpdateRefBatchDelete` | [src/doctor-fixers.js#L4589](../src/doctor-fixers.js#L4589) | Runs git update-ref --stdin with shell: false and hooks disabled to delete refs in a batch. |
| `applyInstallFix` | [src/doctor-fixers.js#L5196](../src/doctor-fixers.js#L5196) | Runs the planned install or repair commands through the injected command runner. |
| `executeHmShadowedFixLocked` | [src/doctor-fixers.js#L7157](../src/doctor-fixers.js#L7157) | Deletes shadowed hm install files and directories after confirmation-time safety checks.; Runs package-manager or elevated removal commands with shell: false for shadowed hm installs. |
| `applyNpmAllowScriptsFix` | [src/doctor-fixers.js#L7623](../src/doctor-fixers.js#L7623) | Runs the planned npm configuration command to allow install scripts. |
| `execWithStdin` | [src/dotfiles.js#L5160](../src/dotfiles.js#L5160) | Spawns a command with shell: false, streams input over stdin, and enforces output, timeout, and abort limits. |
| `probeLspBinaryVersionSync` | [src/ecosystem/lsps.js#L316](../src/ecosystem/lsps.js#L316) | Runs a detected language server binary with a version flag and a timeout. |
| `probeLspBinaryVersionAsync` | [src/ecosystem/lsps.js#L346](../src/ecosystem/lsps.js#L346) | Asynchronously runs a detected language server binary with a version flag and a timeout. |
| `probeStdioMcpServer` | [src/live-probes.js#L2546](../src/live-probes.js#L2546) | Spawns opt-in local stdio MCP servers with sanitized child environment, shell: false, bounded JSON-RPC framing, and workspace trust checks. |
| `probeTier1AuthHealth` | [src/live-probes.js#L5130](../src/live-probes.js#L5130) | Probes Tier-1 harness CLI auth health via read-only subprocesses and inspects JWT expiry metadata without exposing token values. |
| `runMuxCommandTail` | [src/mux/detect.js#L768](../src/mux/detect.js#L768) | Spawns a terminal multiplexer capture command and retains a bounded tail of its stdout. |
| `copyToClipboard` | [src/platform.js#L1348](../src/platform.js#L1348) | Pipes text to a platform clipboard command with shell: false. |
| `copyToClipboardAsync` | [src/platform.js#L1470](../src/platform.js#L1470) | Asynchronously pipes text to a platform clipboard command with a per-candidate timeout. |
| `openExternalTarget` | [src/platform.js#L1567](../src/platform.js#L1567) | Spawns the platform file manager or browser to open a URL, file, or folder. |
| `scanRunningProcesses` | [src/processes.js#L525](../src/processes.js#L525) | Reads local running process tables (Windows tasklist, Linux /proc, macOS ps) read-only to detect active AI harnesses and desktop apps. |
| `checkGitignoreLeaksAsync` | [src/project-audit.js#L1021](../src/project-audit.js#L1021) | Runs git, resolved outside the audited repository, with shell: false to list tracked and ignored local agent files. |
| `checkGitignoreLeaksSync` | [src/project-audit.js#L1095](../src/project-audit.js#L1095) | Runs git, resolved outside the audited repository, with shell: false to list tracked and ignored local agent files. |
| `validateInstallAction` | [src/registry.js#L414](../src/registry.js#L414) | Validates remote registry install actions against an allowlisted package-manager grammar (npm, uv, cargo, winget, rustup, go, brew) and derives deterministic labels. |
| `renderAnsiToPng` | [src/remote/ansi-render.js#L344](../src/remote/ansi-render.js#L344) | Launches a locally installed Edge/Chromium without a shell, on a private temporary profile, to rasterize an already home-path-redacted screen capture. |
| `spawnHeadlessRemoteProcess` | [src/remote/headless.js#L125](../src/remote/headless.js#L125) | Spawns a detached headless hm remote TUI child process with shell: false and waits for its private session descriptor. |
| `execCapture` | [src/scanner.js#L384](../src/scanner.js#L384) | Runs a short probe command through captureSubprocess with a timeout and process-tree teardown. |
| `runSelfUpdate` | [src/self-update.js#L3864](../src/self-update.js#L3864) | Updates hm in place for verified git checkouts, release-installer archives, or global npm installs while refusing dirty trees, downgrades, and unmanaged directories. |
| `openSessionInTerminal` | [src/sessions.js#L1525](../src/sessions.js#L1525) | Spawns a terminal emulator with shell: false to resume a session in a new window or tab. |
| `terminateChildProcess` | [src/subprocess.js#L49](../src/subprocess.js#L49) | Terminates spawned child process trees using detached POSIX process-group SIGKILL or Windows taskkill /PID /T /F without PID-reuse hazards. |
| `captureSubprocess` | [src/subprocess.js#L166](../src/subprocess.js#L166) | Spawns asynchronous child processes with shell: false, explicit argv, bounded stdout/stderr buffers, timeout/AbortSignal teardown, and signal-aware exit normalization. |
| `captureSubprocessSync` | [src/subprocess.js#L398](../src/subprocess.js#L398) | Spawns synchronous child processes with shell: false, explicit argv, bounded maxBuffer, timeout, and signal-aware exit normalization. |
| `submitBugReportViaGh` | [src/tui/bug-report.js#L1405](../src/tui/bug-report.js#L1405) | Submits a secret-redacted bug report to GitHub via gh issue create with shell: false and body piped over stdin. |
| `openBugReportInBrowser` | [src/tui/bug-report.js#L1486](../src/tui/bug-report.js#L1486) | Opens a validated pre-filled GitHub issue URL in the system browser using a checkout-safe launcher. |
| `isPosixForegroundTty` | [src/tui/handoff.js#L1096](../src/tui/handoff.js#L1096) | Runs ps with shell: false to check foreground terminal ownership. |
| `capturePosixTermios` | [src/tui/handoff.js#L1150](../src/tui/handoff.js#L1150) | Runs stty with shell: false to capture terminal settings. |
| `restorePosixTermios` | [src/tui/handoff.js#L1175](../src/tui/handoff.js#L1175) | Runs stty with shell: false to restore terminal settings. |
| `readPosixProcessTable` | [src/tui/handoff.js#L1198](../src/tui/handoff.js#L1198) | Reads the process table, running ps with shell: false when needed. |
| `startInteractiveHandoff` | [src/tui/handoff.js#L1446](../src/tui/handoff.js#L1446) | Spawns and supervises an interactive troubleshooting agent with shell: false.; Creates and removes a temporary status file for the supervised handoff. |
| `handleRunModalKeypress` | [src/tui/keypress/run-modal.js#L28](../src/tui/keypress/run-modal.js#L28) | Relaunches hm with the current Node executable and arguments, shell: false. |
| `killProcessTree` | [src/updater.js#L92](../src/updater.js#L92) | Terminates active streaming child processes and their process trees cleanly via taskkill /T /F on Windows or process-group signals on POSIX. |
| `runStreamingCommand` | [src/updater.js#L2396](../src/updater.js#L2396) | Executes package-manager, repair, or update commands with shell: false, Windows CWD-shadow protection, bash pipefail enforcement, and live streaming output. |
| `updateHostHarness` | [src/updater.js#L2718](../src/updater.js#L2718) | Executes a harness's configured host update command via runStreamingCommand. |
| `installDiscoverHarness` | [src/updater.js#L2738](../src/updater.js#L2738) | Executes an allowlisted Discover catalog install command via runStreamingCommand. |
| `updateWslHarness` | [src/updater.js#L2760](../src/updater.js#L2760) | Executes a harness update inside a specified WSL distribution via wsl.exe with bash pipefail wrapping. |
| `removeInstallAction` | [src/updater.js#L2916](../src/updater.js#L2916) | Uninstalls duplicate npm or standalone harness installations and cleans associated user PATH entries. |
| `createOsPackageOwnerResolver` | [src/utilities.js#L833](../src/utilities.js#L833) | Executes read-only OS package ownership queries (dpkg -S, rpm -qf, pacman -Qoq, apk info --who-owns, port provides). |
| `scanWslDistro` | [src/wsl.js#L815](../src/wsl.js#L815) | Executes the batched read-only bash probe inside a specified WSL distribution via wsl.exe and caches complete inventory results. |
| `terminateWslDistro` | [src/wsl.js#L961](../src/wsl.js#L961) | Terminates a single running WSL distribution via wsl.exe --terminate. |
| `shutdownWsl` | [src/wsl.js#L982](../src/wsl.js#L982) | Shuts down all running WSL2 distributions and the WSL2 lightweight VM via wsl.exe --shutdown. |

<a id="secret-redaction"></a>
## `secret-redaction` — Secret Redaction (16)

Single-pass scrubbing of credentials, PEM private keys, JWTs, URLs, auth headers, and config diff secrets.

| Symbol | Location | Boundary |
| --- | --- | --- |
| `redactActivityText` | [src/activity-log.js#L69](../src/activity-log.js#L69) | Redacts secrets, bearer tokens, API keys, URL credentials, environment assignments, and credential-file paths from every activity-log field before it is persisted or displayed. |
| `sanitizeActivityEntry` | [src/activity-log.js#L112](../src/activity-log.js#L112) | Allow-lists the activity-log schema and redacts summary, targets, error, and command fields so no unvetted key or raw value is written to or rendered from activity.jsonl. |
| `isProtectedBackupAuthPath` | [src/backup.js#L338](../src/backup.js#L338) | Identifies protected credential, auth, and private key paths excluded from backup snapshots and restores. |
| `redactStructuredConfigForDiff` | [src/doctor-fixers.js#L591](../src/doctor-fixers.js#L591) | Structurally masks env, headers, and secret-like keys in JSON/JSONC/TOML configs before rendering unified diff previews. |
| `sanitizeInventoryForCache` | [src/inventory-cache.js#L213](../src/inventory-cache.js#L213) | Projects inventory rows onto a fixed allowlist of primitive display fields, dropping command specs, env vars, nested config objects, and secret-looking strings before anything is persisted. |
| `redactProxyUrl` | [src/net.js#L632](../src/net.js#L632) | Strips embedded username/password credentials from proxy URLs fail-closed before logging or error reporting. |
| `redactPemBlocks` | [src/redaction.js#L117](../src/redaction.js#L117) | Redacts PEM and OpenPGP private key blocks fail-closed, including truncated streams missing a BEGIN marker. |
| `redactJsonSecretValues` | [src/redaction.js#L172](../src/redaction.js#L172) | Redacts JSON secret field values (strings, scalars, arrays, objects) in linear time without regex backtracking. |
| `redactYamlSecretBlocks` | [src/redaction.js#L314](../src/redaction.js#L314) | Redacts YAML secret key lines and indented multiline continuation blocks fail-closed. |
| `redactUrlMatch` | [src/redaction.js#L380](../src/redaction.js#L380) | Redacts URL userinfo credentials, non-diagnostic query parameters, webhook capability paths, and URL fragments. |
| `redactStandaloneJwts` | [src/redaction.js#L469](../src/redaction.js#L469) | Redacts standalone three-part base64url JWT tokens in linear time. |
| `redactCliArgCredentials` | [src/redaction.js#L523](../src/redaction.js#L523) | Redacts credential values that follow secret-bearing CLI flags without touching already-redacted or placeholder values. |
| `redactSensitiveOutput` | [src/redaction.js#L579](../src/redaction.js#L579) | Runs the full single-pass redaction pipeline stripping ANSI/control chars, home paths, PEM keys, JSON/YAML secrets, URLs, API tokens, auth headers, CLI flags, and JWTs. |
| `redactSecretsText` | [src/redaction.js#L663](../src/redaction.js#L663) | Applies single-pass secret redaction to arbitrary diagnostic or log text before display or export. |
| `redactRecordedPayload` | [src/remote/recorder.js#L36](../src/remote/recorder.js#L36) | Redacts remote input on ingest: typed/pasted text is dropped, keys entered into text fields are masked, and action values are secret- and home-path-redacted. |
| `getGithubApiAuthHeaders` | [src/versions.js#L913](../src/versions.js#L913) | Attaches optional GITHUB_TOKEN/GH_TOKEN bearer auth strictly to https://api.github.com requests and refuses all other hosts or credentialed URLs. |

<a id="backup-store"></a>
## `backup-store` — Backup Store (7)

Content-addressable config snapshots, auth-file exclusions, atomic restores, deletion, and local exports.

| Symbol | Location | Boundary |
| --- | --- | --- |
| `runAutoBackup` | [src/auto-backup.js#L286](../src/auto-backup.js#L286) | Takes change-detected background snapshots without blocking, writing nothing when watched files are unchanged. |
| `isProtectedBackupAuthPath` | [src/backup.js#L338](../src/backup.js#L338) | Identifies protected credential, auth, and private key paths excluded from backup snapshots and restores. |
| `createBackupSnapshot` | [src/backup.js#L3413](../src/backup.js#L3413) | Captures an atomic content-addressable snapshot of eligible local configs under a store lock while excluding protected auth/credential files. |
| `restoreBackupSnapshot` | [src/backup.js#L4879](../src/backup.js#L4879) | Restores snapshot files atomically with pre-restore safety backup, path-escape/symlink validation, and auth-file exclusion. |
| `deleteBackupSnapshot` | [src/backup.js#L5280](../src/backup.js#L5280) | Validates snapshot IDs, rejects symlink targets, deletes snapshot metadata under store lock, and garbage-collects unreferenced blobs. |
| `exportBackupSnapshot` | [src/backup.js#L5428](../src/backup.js#L5428) | Exports snapshot contents to a validated local directory while rejecting UNC/root/home/symlink-escape destinations. |
| `cmdBackup` | [src/cli/backup.js#L114](../src/cli/backup.js#L114) | Dispatches CLI backup create, list, diff, restore, delete, prune, and export operations with confirmation and dry-run guards. |

<a id="config-writes"></a>
## `config-writes` — Config & File Writes (63)

Atomic file persistence, config.json mutations, symlink-safe remediation writes, and controlled cleanup.

| Symbol | Location | Boundary |
| --- | --- | --- |
| `openActivityFd` | [src/activity-log.js#L199](../src/activity-log.js#L199) | Opens activity.jsonl with O_NOFOLLOW on a single descriptor and fstat-validates it (regular file, single link, owned by the current user, mode 0600) so symlinks, FIFOs, and hard links are refused without a check-then-use race. |
| `appendActivity` | [src/activity-log.js#L430](../src/activity-log.js#L430) | Appends one redacted JSON line to <configDir>/activity.jsonl through a single O_APPEND\|O_NOFOLLOW descriptor (0600), and while holding an O_EXCL writer lock atomically rewrites the file when it would exceed 500 entries or 512 KiB; writes nothing when activityLogEnabled is false. |
| `readActivityLog` | [src/activity-log.js#L497](../src/activity-log.js#L497) | Reads activity.jsonl through a single O_NOFOLLOW descriptor, refuses symlinks and non-regular files, and re-sanitizes every record before it is returned. |
| `clearActivityLog` | [src/activity-log.js#L550](../src/activity-log.js#L550) | Deletes <configDir>/activity.jsonl with unlink (never following a symlink to its target) for the explicit hm log --clear command, under the writer lock so an in-flight rotation cannot restore the deleted records. |
| `restoreBackupSnapshot` | [src/backup.js#L4879](../src/backup.js#L4879) | Restores snapshot files atomically with pre-restore safety backup, path-escape/symlink validation, and auth-file exclusion. |
| `resolveSafeSavePath` | [src/cli/bug-report.js#L38](../src/cli/bug-report.js#L38) | Validates local output paths for hm bug-report --save, rejecting UNC/WSL paths, directories, and symlinked files or parent directories. |
| `persistConfigOrFail` | [src/cli/config.js#L114](../src/cli/config.js#L114) | Persists CLI config mutations via saveConfigSafe and reports structured write failures. |
| `isSafePurgeDir` | [src/cli/config.js#L132](../src/cli/config.js#L132) | Verifies that hm config purge targets only an owned harness-mgr directory and never a root, home, or symlinked path. |
| `cmdLog` | [src/cli/log.js#L43](../src/cli/log.js#L43) | Implements hm log: prints the re-sanitized activity log (text or JSON) and deletes activity.jsonl only for --clear after an interactive confirmation or an explicit --yes. |
| `withCliActivity` | [src/cli/shared.js#L1505](../src/cli/shared.js#L1505) | Wraps mutating CLI commands so each appends one secret-redacted record to activity.jsonl; an append failure never changes the command result or exit code. |
| `loadConfig` | [src/config.js#L758](../src/config.js#L758) | Reads config.json and performs one-time legacy harness-manager directory migration when no explicit config directory override is provided. |
| `saveConfigSafe` | [src/config.js#L1104](../src/config.js#L1104) | Validates and atomically persists partial config.json updates with symlink traversal protection and structured error reporting. |
| `replaceConfigSafe` | [src/config.js#L1118](../src/config.js#L1118) | Atomically replaces config.json with a normalized full configuration object without preserving stale or unknown keys. |
| `applyDuplicateParagraphFix` | [src/doctor-fix-dup-paragraph.js#L453](../src/doctor-fix-dup-paragraph.js#L453) | Backs up, re-checks hashes, then atomically rewrites, deletes, or symlinks the planned instruction files. |
| `verifyNoSymlinkedAncestors` | [src/doctor-fixers.js#L551](../src/doctor-fixers.js#L551) | Verifies that a mutation target and all ancestors inside a trusted root contain no symlinks or junctions and stay within the root realpath. |
| `applyHookCrlfFix` | [src/doctor-fixers.js#L1128](../src/doctor-fixers.js#L1128) | Atomically rewrites a hook script with LF line endings. |
| `applyPathHygieneFix` | [src/doctor-fixers.js#L1615](../src/doctor-fixers.js#L1615) | Writes a 0600 backup of the user PATH before replacing it. |
| `applyStaleLockFix` | [src/doctor-fixers.js#L1816](../src/doctor-fixers.js#L1816) | Deletes a lockfile after re-checking that it is stale. |
| `applyMcpWindowsFix` | [src/doctor-fixers.js#L3587](../src/doctor-fixers.js#L3587) | Atomically rewrites an MCP config file with the planned Windows command wrapper. |
| `applySkillDuplicateFix` | [src/doctor-fixers.js#L3965](../src/doctor-fixers.js#L3965) | Replaces a duplicate skill directory with a link to the canonical copy, or deletes it, with rollback. |
| `removeEmptiedParentDirs` | [src/doctor-fixers.js#L4553](../src/doctor-fixers.js#L4553) | Removes only parent directories that a prune left empty. |
| `applyStateBloatFix` | [src/doctor-fixers.js#L4669](../src/doctor-fixers.js#L4669) | Deletes planned stale state files and atomically writes the related records. |
| `acquireHmCleanupLock` | [src/doctor-fixers.js#L7069](../src/doctor-fixers.js#L7069) | Creates, reclaims, and removes the exclusive lockfile for shadowed hm install cleanup. |
| `executeHmShadowedFixLocked` | [src/doctor-fixers.js#L7157](../src/doctor-fixers.js#L7157) | Deletes shadowed hm install files and directories after confirmation-time safety checks.; Runs package-manager or elevated removal commands with shell: false for shadowed hm installs. |
| `applyDoctorFix` | [src/doctor-fixers.js#L7750](../src/doctor-fixers.js#L7750) | Executes planned Doctor remediations (config rewrites, chmod 0600 auth fixes, CRLF stripping, PATH cleanup, and lock removal) with pre-mutation backups. |
| `withDotfilesLock` | [src/dotfiles.js#L750](../src/dotfiles.js#L750) | Creates and removes the exclusive <configDir>/dotfiles.lock file that serializes dotfiles mutations. |
| `saveDotfilesState` | [src/dotfiles.js#L1025](../src/dotfiles.js#L1025) | Atomically writes <configDir>/dotfiles-state.json with mode 0600. |
| `copyDirectorySafe` | [src/dotfiles.js#L3195](../src/dotfiles.js#L3195) | Creates directories and atomically writes each file of a validated tree into the target without following symlinks. |
| `removeExistingTarget` | [src/dotfiles.js#L3237](../src/dotfiles.js#L3237) | Deletes an existing file, symlink, junction, or directory at a link target before re-linking. |
| `writeFileExclusive` | [src/dotfiles.js#L3368](../src/dotfiles.js#L3368) | Creates a file with the wx flag so it never replaces an existing file, removing it again on a failed write. |
| `createLinkAt` | [src/dotfiles.js#L3400](../src/dotfiles.js#L3400) | Creates a symlink, junction, or exclusive copy at a dotfile target path. |
| `restoreAside` | [src/dotfiles.js#L3486](../src/dotfiles.js#L3486) | Moves a set-aside original back to its target path without overwriting a newer file. |
| `publishStagedExclusive` | [src/dotfiles.js#L3552](../src/dotfiles.js#L3552) | Moves a staged replacement into a target path only while that path is empty. |
| `applyCrossPlatformLink` | [src/dotfiles.js#L3613](../src/dotfiles.js#L3613) | Creates parent directories and replaces an allowlisted host target with a link or copy, setting the original aside first. |
| `exportDotfiles` | [src/dotfiles.js#L4032](../src/dotfiles.js#L4032) | Writes allowlisted, secret-redacted agent dotfiles into the chosen export directory. |
| `unlinkDotfilesUnlocked` | [src/dotfiles.js#L4562](../src/dotfiles.js#L4562) | Renames hm-managed link targets aside, removes them, and restores the originals. |
| `syncWslDotfiles` | [src/dotfiles.js#L5738](../src/dotfiles.js#L5738) | Writes allowlisted, redacted host dotfiles into WSL distros, backing up replaced files inside the distro; never mutates host files. |
| `writeFileAtomic` | [src/fs-safe.js#L65](../src/fs-safe.js#L65) | Atomically writes files via exclusive sibling temp files (O_CREAT\|O_EXCL), explicit POSIX mode 0600, fsync, and bounded Windows rename retries. |
| `loadInventoryCache` | [src/inventory-cache.js#L363](../src/inventory-cache.js#L363) | Reads `<configDir>/inventory-cache.json` through a single O_NOFOLLOW file descriptor (fstat-checked regular file, owner match, 2 MB cap) and re-applies the display-field allowlist to the parsed content. |
| `saveInventoryCache` | [src/inventory-cache.js#L411](../src/inventory-cache.js#L411) | Writes allowlisted inventory display metadata to `<configDir>/inventory-cache.json` via an exclusive temp file, mode 0600, fsync, and atomic rename; refuses to write when any key or value looks sensitive. |
| `invalidateInventoryCache` | [src/inventory-cache.js#L442](../src/inventory-cache.js#L442) | Unlinks `<configDir>/inventory-cache.json`, or atomically rewrites it (mode 0600) without the invalidated buckets or item IDs. |
| `ensureSafeTargetDir` | [src/platform.js#L106](../src/platform.js#L106) | Creates a 0700 migration target directory. |
| `tryReclaimStaleBackupLockLocal` | [src/platform.js#L221](../src/platform.js#L221) | Writes a reclaim marker and deletes a stale backup migration lock. |
| `acquireExclusiveBackupMigrationLock` | [src/platform.js#L309](../src/platform.js#L309) | Creates the exclusive backup migration lockfile. |
| `copyFileSingleFdNoFollow` | [src/platform.js#L357](../src/platform.js#L357) | Copies one file into place without following symlinks. |
| `copyDirNoFollowSafe` | [src/platform.js#L513](../src/platform.js#L513) | Recursively copies a directory without following symlinks. |
| `migrateLegacyDirPair` | [src/platform.js#L586](../src/platform.js#L586) | Moves a legacy hm directory to its new location and removes the emptied source. |
| `writeCachedRemoteRegistry` | [src/registry.js#L1056](../src/registry.js#L1056) | Atomically writes schema-validated remote registry snapshots to per-URL SHA-256 cache files with mode 0600 and bounded cache pruning. |
| `writeSessionDescriptor` | [src/remote/protocol.js#L153](../src/remote/protocol.js#L153) | Writes local remote session descriptor files atomically with mode 0600 inside a private 0700/ACL-protected session directory. |
| `pruneHarnessCache` | [src/sessions.js#L1042](../src/sessions.js#L1042) | Deletes entries only inside the designated cache subdirectories of a harness. |
| `writeMacCommandLauncher` | [src/sessions.js#L1487](../src/sessions.js#L1487) | Writes a private, self-deleting launcher script to a temporary directory. |
| `recoverStaleBaselinesLock` | [src/sync/drift-store.js#L542](../src/sync/drift-store.js#L542) | Removes a stale sync baseline lock while holding an exclusive recovery marker. |
| `withBaselinesLock` | [src/sync/drift-store.js#L586](../src/sync/drift-store.js#L586) | Creates and removes the exclusive lockfile next to sync-baselines.json. |
| `updateSyncBaselines` | [src/sync/drift-store.js#L708](../src/sync/drift-store.js#L708) | Atomically merges baseline updates into sync-baselines.json under the lock. |
| `saveSyncBaselines` | [src/sync/drift-store.js#L763](../src/sync/drift-store.js#L763) | Atomically writes sync-baselines.json with mode 0600 and a size cap. |
| `createFileNoReplace` | [src/sync/drift-store.js#L978](../src/sync/drift-store.js#L978) | Creates a managed file without ever replacing an existing one. |
| `writeManagedFileAtomic` | [src/sync/drift-store.js#L1046](../src/sync/drift-store.js#L1046) | Atomically writes a managed file inside the project root and rejects symlink escapes. |
| `recordTuiActivity` | [src/tui/actions/activity.js#L43](../src/tui/actions/activity.js#L43) | Appends one secret-redacted TUI activity record to activity.jsonl (honoring activityLogEnabled) and never throws into the TUI event loop. |
| `createCleanupActions` | [src/tui/actions/cleanup.js#L20](../src/tui/actions/cleanup.js#L20) | Deletes duplicate skill directories and stale lockfiles after confirmation and safety re-checks. |
| `startInteractiveHandoff` | [src/tui/handoff.js#L1446](../src/tui/handoff.js#L1446) | Spawns and supervises an interactive troubleshooting agent with shell: false.; Creates and removes a temporary status file for the supervised handoff. |
| `cleanLeftoverArtifacts` | [src/updater.js#L3352](../src/updater.js#L3352) | Deletes approved leftover .old/.broken backup binaries while retaining the newest rollback copy unless purged. |
| `writeVersionCache` | [src/versions.js#L413](../src/versions.js#L413) | Sanitizes and atomically writes version-cache.json with mode 0600. |
| `saveWslDistroCache` | [src/wsl.js#L294](../src/wsl.js#L294) | Atomically writes the WSL distro inventory cache file. |

<a id="wsl-probe"></a>
## `wsl-probe` — WSL Probing (10)

Read-only WSL distro enumeration, batched Linux inventory probes, and explicit distro termination/shutdown.

| Symbol | Location | Boundary |
| --- | --- | --- |
| `listWslDistrosResolved` | [src/dotfiles.js#L4866](../src/dotfiles.js#L4866) | Runs the resolved wsl.exe --list --verbose without starting stopped distros. |
| `probeWslDistroDotfiles` | [src/dotfiles.js#L5286](../src/dotfiles.js#L5286) | Runs a read-only dotfile probe inside one WSL distro through the resolved wsl.exe with shell: false. |
| `partitionWslPathDirs` | [src/inventory-cache.js#L616](../src/inventory-cache.js#L616) | Classifies PATH entries by string pattern only (`/mnt/<drive>`); performs no filesystem access. |
| `updateWslHarness` | [src/updater.js#L2760](../src/updater.js#L2760) | Executes a harness update inside a specified WSL distribution via wsl.exe with bash pipefail wrapping. |
| `listWslDistros` | [src/wsl.js#L348](../src/wsl.js#L348) | Runs wsl.exe --list --verbose read-only to enumerate WSL distributions and running states without waking stopped WSL2 VMs. |
| `buildWslProbeScript` | [src/wsl.js#L398](../src/wsl.js#L398) | Builds a bounded read-only bash inventory script from allowlisted catalog binary names for probing inside a WSL distro. |
| `scanWslDistro` | [src/wsl.js#L815](../src/wsl.js#L815) | Executes the batched read-only bash probe inside a specified WSL distribution via wsl.exe and caches complete inventory results. |
| `scanRunningWslDistros` | [src/wsl.js#L919](../src/wsl.js#L919) | Probes only already-running WSL distributions and returns cached results for stopped distros without starting stopped VMs. |
| `terminateWslDistro` | [src/wsl.js#L961](../src/wsl.js#L961) | Terminates a single running WSL distribution via wsl.exe --terminate. |
| `shutdownWsl` | [src/wsl.js#L982](../src/wsl.js#L982) | Shuts down all running WSL2 distributions and the WSL2 lightweight VM via wsl.exe --shutdown. |

<a id="self-update"></a>
## `self-update` — Self-Update (3)

Install-mode classification, release version checks, and verified in-place upgrades for git, release, and npm installs.

| Symbol | Location | Boundary |
| --- | --- | --- |
| `detectInstallMode` | [src/self-update.js#L275](../src/self-update.js#L275) | Classifies the active hm installation (git, homebrew, release, global npm, or manual) using checkout, Cellar, and release ownership markers. |
| `checkSelfUpdate` | [src/self-update.js#L417](../src/self-update.js#L417) | Queries npm registry or GitHub Releases (with anonymous fallback and redirect probe) for newer hm versions and caches results locally. |
| `runSelfUpdate` | [src/self-update.js#L3864](../src/self-update.js#L3864) | Updates hm in place for verified git checkouts, release-installer archives, or global npm installs while refusing dirty trees, downgrades, and unmanaged directories. |

<a id="remote-control"></a>
## `remote-control` — Remote Control (12)

Opt-in local IPC and HTTP(S) TUI debug server, constant-time bearer auth, headless spawning, and client RPC.

| Symbol | Location | Boundary |
| --- | --- | --- |
| `dispatchCommand` | [src/cli/dispatch.js#L270](../src/cli/dispatch.js#L270) | Parses CLI/TUI startup flags, forwards opt-in remote-control server options to runTui, and dispatches subcommands. |
| `cmdRemote` | [src/cli/remote.js#L229](../src/cli/remote.js#L229) | Dispatches hm remote client subcommands (sessions, spawn, info, screen, state, key, mouse, paste, wait, events, stop) with output sanitization. |
| `renderAnsiToPng` | [src/remote/ansi-render.js#L344](../src/remote/ansi-render.js#L344) | Launches a locally installed Edge/Chromium without a shell, on a private temporary profile, to rasterize an already home-path-redacted screen capture. |
| `callRemote` | [src/remote/client.js#L412](../src/remote/client.js#L412) | Sends authenticated JSON-RPC commands to a local IPC pipe/socket or remote HTTP(S) hm debug server. |
| `watchRemoteEvents` | [src/remote/client.js#L425](../src/remote/client.js#L425) | Subscribes to authenticated NDJSON event streams from a local IPC or remote HTTP(S) hm instance. |
| `runHeadlessRemoteTui` | [src/remote/headless.js#L43](../src/remote/headless.js#L43) | Runs an interactive hm TUI on virtual TTY streams with opt-in remote control attached. |
| `spawnHeadlessRemoteProcess` | [src/remote/headless.js#L125](../src/remote/headless.js#L125) | Spawns a detached headless hm remote TUI child process with shell: false and waits for its private session descriptor. |
| `verifyTokenConstantTime` | [src/remote/protocol.js#L113](../src/remote/protocol.js#L113) | Performs constant-time SHA-256 bearer token verification via crypto.timingSafeEqual so token length and bytes never leak via timing. |
| `writeSessionDescriptor` | [src/remote/protocol.js#L153](../src/remote/protocol.js#L153) | Writes local remote session descriptor files atomically with mode 0600 inside a private 0700/ACL-protected session directory. |
| `redactRecordedPayload` | [src/remote/recorder.js#L36](../src/remote/recorder.js#L36) | Redacts remote input on ingest: typed/pasted text is dropped, keys entered into text fields are masked, and action values are secret- and home-path-redacted. |
| `startRemoteControlServer` | [src/remote/server.js#L305](../src/remote/server.js#L305) | Starts the opt-in IPC and HTTP(S) TUI debug server with 256-bit bearer auth, Origin blocking, TLS-required LAN binds, rate limiting, 64 KiB body caps, and secret-redacted outputs. |
| `startIsolatedSession` | [src/remote/soak-session.js#L87](../src/remote/soak-session.js#L87) | Spawns a headless hm session with a temporary home/config/cache; the soak run sends it navigation keys and resizes only. |

## Reserved / Zero-Entrypoint Domains

- `telemetry`: 0 annotated entrypoints. Reserved domain for future opt-in telemetry boundaries (zero runtime entrypoints in the current codebase).
