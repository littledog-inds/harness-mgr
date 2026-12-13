<!-- Generated deterministically by scripts/generate-trust-index.mjs — do not edit manually. -->
<!-- Regenerate: npm run trust:generate | Verify: npm run trust:check -->

# Trust & Security-Boundary Code Index

[README](../README.md) › Trust index

This index maps every JSDoc-annotated security-boundary entrypoint across `bin/` and `src/` to its exact file and line number. CI verifies that this file stays synchronized with the codebase via `npm run trust:check`.

## Summary

- **Annotated entrypoints:** 257 across 90 source files and 8 active domains
- **Schema domains:** 9 (`network`, `subprocess`, `secret-redaction`, `backup-store`, `config-writes`, `wsl-probe`, `self-update`, `remote-control`, `telemetry`)
- **Verification command:** `npm run trust:check` (regenerate after boundary edits with `npm run trust:generate`)

| Domain | Entrypoints | Files | Scope |
| --- | ---: | ---: | --- |
| [`network`](#network) | 21 | 12 | Outbound HTTP(S) requests, proxy/NO_PROXY routing, remote registry fetches, and API metadata probes. |
| [`subprocess`](#subprocess) | 73 | 37 | Shell-free child process spawning, process-tree teardown, live streaming commands, and browser/CLI launchers. |
| [`secret-redaction`](#secret-redaction) | 21 | 10 | Single-pass scrubbing of credentials, PEM private keys, JWTs, URLs, auth headers, and config diff secrets. |
| [`backup-store`](#backup-store) | 11 | 7 | Content-addressable config snapshots, auth-file exclusions, atomic restores, deletion, and local exports. |
| [`config-writes`](#config-writes) | 99 | 45 | Atomic file persistence, config.json mutations, symlink-safe remediation writes, and controlled cleanup. |
| [`wsl-probe`](#wsl-probe) | 10 | 4 | Read-only WSL distro enumeration, batched Linux inventory probes, and explicit distro termination/shutdown. |
| [`self-update`](#self-update) | 3 | 1 | Install-mode classification, release version checks, and verified in-place upgrades for git, release, and npm installs. |
| [`remote-control`](#remote-control) | 19 | 13 | Opt-in local IPC and HTTP(S) TUI debug server, constant-time bearer auth, headless spawning, and client RPC. |
| `telemetry` | 0 | 0 | Reserved domain for future opt-in telemetry boundaries (zero runtime entrypoints in the current codebase). |

## How to Audit

1. Run `npm run trust:check` to confirm every symbol and line number below matches the current source tree.
2. Follow the relative links (`../src/...#L<line>`) to inspect each security-boundary entrypoint directly.
3. When adding or modifying code that touches outbound networking, subprocesses, secret redaction, backups, config/file writes, WSL probing, self-update, remote control, or telemetry, annotate the entrypoint with JSDoc `@feature <domain>` and `@boundary <what it reads, writes, executes, or sends>` tags and run `npm run trust:generate`.

<a id="network"></a>
## `network` — Network (21)

Outbound HTTP(S) requests, proxy/NO_PROXY routing, remote registry fetches, and API metadata probes.

| Symbol | Location | Boundary |
| --- | --- | --- |
| `submitBugReportViaGh` | [src/bug-report.js#L1549](../src/bug-report.js#L1549) | Submits a secret-redacted bug report to GitHub via gh issue create with shell: false and body piped over stdin. |
| `cmdErrors` | [src/cli/errors.js#L393](../src/cli/errors.js#L393) | Implements hm errors: reads the redacted error journal, refreshes linked GitHub issue status through gh, files new errors as issues only after confirmation or --yes, and dismisses or clears records on request. |
| `runScopedRefresh` | [src/cli/refresh.js#L322](../src/cli/refresh.js#L322) | `hm refresh <id>` fetches that one install's latest upstream version; `hm refresh --local` and `hm refresh <id> --local` open no socket. |
| `refreshErrorStatuses` | [src/error-upload.js#L222](../src/error-upload.js#L222) | Queries GitHub issue status for linked error-journal records through gh (shell: false) and caches the result in errors.jsonl; makes no request in offline mode. |
| `uploadErrorBatch` | [src/error-upload.js#L284](../src/error-upload.js#L284) | Creates GitHub issues for redacted error-journal records via gh issue create (shell: false, body over stdin), searches open issues by fingerprint first, and records each issue number in errors.jsonl immediately. |
| `probeHttpMcpServer` | [src/live-probes.js#L3560](../src/live-probes.js#L3560) | Performs opt-in HTTP/SSE JSON-RPC MCP initialize and tools/list probes with timeout enforcement and redacted error reporting. |
| `resolveProxyUrl` | [src/net.js#L943](../src/net.js#L943) | Reads HTTP(S)_PROXY/ALL_PROXY/NO_PROXY environment variables and validates http(s) proxy URLs without leaking credentials. |
| `redactProxyUrl` | [src/net.js#L957](../src/net.js#L957) | Strips embedded username/password credentials from proxy URLs fail-closed before logging or error reporting. |
| `fetchWithNetPolicy` | [src/net.js#L2167](../src/net.js#L2167) | Executes outbound HTTP(S) requests with --offline/HM_OFFLINE/offlineMode kill-switch enforcement, --trace-net/HM_DEBUG_NET redacted stderr tracing, timeout linking, proxy/NO_PROXY routing, redirect header stripping, response size caps, and error credential redaction. |
| `getNodeLtsInfo` | [src/node-runtime.js#L464](../src/node-runtime.js#L464) | Fetches https://nodejs.org/dist/index.json via fetchWithNetPolicy (honors --offline and --timeout) and reuses a cached copy for 24 h; the cache holds the Active LTS summary and the latest version per major. |
| `validateInstallAction` | [src/registry.js#L443](../src/registry.js#L443) | Validates remote registry install actions against an allowlisted package-manager grammar (npm, uv, cargo, winget, rustup, go, brew, flatpak) and derives deterministic labels. |
| `validateRegistryPayload` | [src/registry.js#L699](../src/registry.js#L699) | Validates and sanitizes untrusted remote or bundled Discover registry JSON payloads, stripping ANSI/control sequences and rejecting unsafe URLs or install actions. |
| `refreshRemoteRegistry` | [src/registry.js#L1537](../src/registry.js#L1537) | Fetches remote Discover registry JSON over HTTPS-only with manual redirect checks, 512 KiB streaming byte cap, schema validation, and per-URL atomic caching. |
| `startRemoteControlServer` | [src/remote/server.js#L383](../src/remote/server.js#L383) | Starts the opt-in IPC and HTTP(S) TUI debug server (refused under the kill-switch) with 256-bit bearer auth, browser and foreign-Host blocking, TLS 1.2+ LAN binds (insecure LAN is read-only, private-source only, and expires), rate, connection, subscriber and wait caps, 64 KiB body caps, and secret-redacted outputs. |
| `checkSelfUpdate` | [src/self-update.js#L476](../src/self-update.js#L476) | Queries npm registry or GitHub Releases (with anonymous fallback and redirect probe) for newer hm versions and caches results locally. |
| `uploadRecordedErrors` | [src/tui/actions/error-inbox.js#L75](../src/tui/actions/error-inbox.js#L75) | Files every new recorded error as a GitHub issue through gh (shell: false) after the user pressed U twice, linking issues that already exist for the fingerprint. |
| `refreshRecordedErrors` | [src/tui/actions/error-inbox.js#L142](../src/tui/actions/error-inbox.js#L142) | Refreshes the GitHub status of linked recorded errors through gh (shell: false) and caches it in errors.jsonl; makes no request in offline mode. |
| `getGithubApiAuthHeaders` | [src/versions.js#L927](../src/versions.js#L927) | Attaches optional GITHUB_TOKEN/GH_TOKEN bearer auth strictly to https://api.github.com requests unless opted out via HM_NO_GITHUB_AUTH=1 or useGithubToken=false, and refuses all other hosts or credentialed URLs. |
| `resolveGithubLatestReleaseRedirect` | [src/versions.js#L990](../src/versions.js#L990) | Sends unauthenticated manual-redirect HEAD/GET probes to GitHub releases/latest and parses validated semver tags from the Location header. |
| `fetchJson` | [src/versions.js#L1125](../src/versions.js#L1125) | Fetches JSON metadata from npm, PyPI, or GitHub APIs via fetchWithNetPolicy with timeout linking and 401 anonymous fallback. |
| `fetchReleaseNotes` | [src/versions.js#L1705](../src/versions.js#L1705) | Fetches latest harness release notes from GitHub Releases, raw GitHub CHANGELOG.md, npm, or PyPI and caches sanitized non-error summaries in version-cache.json. |

<a id="subprocess"></a>
## `subprocess` — Subprocess Execution (73)

Shell-free child process spawning, process-tree teardown, live streaming commands, and browser/CLI launchers.

| Symbol | Location | Boundary |
| --- | --- | --- |
| `getHostArch` | [src/arch.js#L18](../src/arch.js#L18) | Runs a short host command to detect the true OS architecture under emulation. |
| `linuxStageWithoutProc` | [src/atomic-stage.js#L53](../src/atomic-stage.js#L53) | Without Linux procfs, checks an inherited stage descriptor using the current Node executable and a fixed script. |
| `readWindowsSid` | [src/atomic-stage.js#L193](../src/atomic-stage.js#L193) | Runs whoami.exe from the kernel-reported System32 directory to read the current Windows account SID. |
| `stagePrefixAsync` | [src/atomic-stage.js#L211](../src/atomic-stage.js#L211) | Resolves the Windows account SID asynchronously before staging an async restore. |
| `runCommandAsync` | [src/bug-report.js#L1327](../src/bug-report.js#L1327) | Spawns the resolved gh executable with shell: false, a scrubbed handoff environment (GitHub tokens dropped unless allowed), a timeout, and an abort signal. |
| `submitBugReportViaGh` | [src/bug-report.js#L1549](../src/bug-report.js#L1549) | Submits a secret-redacted bug report to GitHub via gh issue create with shell: false and body piped over stdin. |
| `openBugReportInBrowser` | [src/bug-report.js#L1638](../src/bug-report.js#L1638) | Opens a validated pre-filled GitHub issue URL in the system browser using a checkout-safe launcher. |
| `probeInstalledVersion` | [src/cli/install-verify.js#L149](../src/cli/install-verify.js#L149) | Runs the newly installed binary with a version flag through captureSubprocess with shell: false. |
| `runDirectInteractiveSpawn` | [src/cli/launch.js#L411](../src/cli/launch.js#L411) | Spawns the chosen agent CLI interactively with shell: false and forwards AbortSignal cancellation. |
| `killWindowsProcessTree` | [src/cli/shared.js#L3266](../src/cli/shared.js#L3266) | Runs System32 taskkill.exe with shell: false to terminate a pager process tree on Windows. |
| `writePagedOutput` | [src/cli/shared.js#L3298](../src/cli/shared.js#L3298) | Spawns the user pager (PAGER or a default) with shell: false and pipes human-readable output to it. |
| `cmdWorkspace` | [src/cli/workspace.js#L158](../src/cli/workspace.js#L158) | Repo-defined layouts need explicit confirmation (prompt or `--yes`) before any pane runs; panes start only through the shell-free mux adapters. |
| `probeWindowsDesktopMeta` | [src/desktop.js#L803](../src/desktop.js#L803) | Runs one batched PowerShell query for MSIX package and executable version metadata. |
| `isLinuxZedEditorBinary` | [src/desktop.js#L1419](../src/desktop.js#L1419) | Runs a candidate zed binary with shell: false to tell the editor apart from the ZFS Event Daemon. |
| `parseInfoPlist` | [src/desktop.js#L2159](../src/desktop.js#L2159) | Runs the system plist converter with shell: false when a macOS Info.plist cannot be parsed natively. |
| `launchDesktopApp` | [src/desktop.js#L3046](../src/desktop.js#L3046) | Spawns a detected desktop app detached from the terminal with shell: false. |
| `readWindowsRegistryPathDirs` | [src/discover.js#L719](../src/discover.js#L719) | Runs reg.exe query with shell: false to read the Windows registry Path values. |
| `applyNodeUpgradeFix` | [src/doctor-fix-node.js#L147](../src/doctor-fix-node.js#L147) | Runs the owning Node.js manager's exact allowlisted upgrade argv (winget, scoop, the keg owner's brew, volta, fnm, or mise) with shell: false after confirmation. |
| `readWindowsUserPath` | [src/doctor-fixers.js#L1384](../src/doctor-fixers.js#L1384) | Runs PowerShell with shell: false to read the Windows user PATH. |
| `createDefaultWinUserPathAdapter` | [src/doctor-fixers.js#L1406](../src/doctor-fixers.js#L1406) | Runs PowerShell with shell: false to read or write the Windows user PATH. |
| `runGitUpdateRefBatchDelete` | [src/doctor-fixers.js#L4337](../src/doctor-fixers.js#L4337) | Runs git update-ref --stdin with shell: false and hooks disabled to delete refs in a batch. |
| `applyInstallFix` | [src/doctor-fixers.js#L4980](../src/doctor-fixers.js#L4980) | Runs the planned install or repair commands through the injected command runner. |
| `applyLspBrokenFix` | [src/doctor-fixers.js#L5270](../src/doctor-fixers.js#L5270) | Repairs a broken LSP: rewrites a configured command after a strict backup, or runs the planned prerequisite and catalog installers, then rescans. |
| `executeHmShadowedFixLocked` | [src/doctor-fixers.js#L7301](../src/doctor-fixers.js#L7301) | Deletes shadowed hm install files and directories after confirmation-time safety checks.; Runs package-manager or elevated removal commands with shell: false for shadowed hm installs. |
| `applyNpmAllowScriptsFix` | [src/doctor-fixers.js#L7775](../src/doctor-fixers.js#L7775) | Runs the planned npm configuration command to allow install scripts. |
| `agyKeyringPresence` | [src/doctor/agy-auth.js#L28](../src/doctor/agy-auth.js#L28) | Checks Antigravity OAuth entry metadata through a bounded system tool. Discards credential store output after the presence check. |
| `applyInstallFinding` | [src/doctor/fix-install-findings.js#L159](../src/doctor/fix-install-findings.js#L159) | Runs the rechecked catalog installer outside the checkout after a #259 settings snapshot. |
| `execWithStdin` | [src/dotfiles.js#L5299](../src/dotfiles.js#L5299) | Spawns a command with shell: false, streams input over stdin, and enforces output, timeout, and abort limits. |
| `probeLspBinarySync` | [src/ecosystem/lsps.js#L322](../src/ecosystem/lsps.js#L322) | Runs a detected language server binary with a version flag and a timeout. |
| `probeLspBinaryAsync` | [src/ecosystem/lsps.js#L380](../src/ecosystem/lsps.js#L380) | Asynchronously runs a detected language server binary with a version flag and a timeout. |
| `probeStdioMcpServer` | [src/live-probes.js#L2494](../src/live-probes.js#L2494) | Spawns opt-in local stdio MCP servers with sanitized child environment, shell: false, bounded JSON-RPC framing, and workspace trust checks. |
| `probeTier1AuthHealth` | [src/live-probes.js#L5115](../src/live-probes.js#L5115) | Probes Tier-1 harness CLI auth health via read-only subprocesses and inspects JWT expiry metadata without exposing token values. |
| `runMuxCommandTail` | [src/mux/detect.js#L768](../src/mux/detect.js#L768) | Spawns a terminal multiplexer capture command and retains a bounded tail of its stdout. |
| `probeWingetNodePackage` | [src/node-runtime.js#L314](../src/node-runtime.js#L314) | Runs read-only `winget list --id OpenJS.NodeJS[.LTS] -e --disable-interactivity` (no agreement acceptance) with shell: false and a bounded timeout to find the package that owns an MSI Node.js install. |
| `copyToClipboard` | [src/platform.js#L1354](../src/platform.js#L1354) | Pipes text to a platform clipboard command with shell: false. |
| `copyToClipboardAsync` | [src/platform.js#L1476](../src/platform.js#L1476) | Asynchronously pipes text to a platform clipboard command with a per-candidate timeout. |
| `openExternalTarget` | [src/platform.js#L1573](../src/platform.js#L1573) | Spawns the platform file manager or browser to open a URL, file, or folder. |
| `scanRunningProcesses` | [src/processes.js#L525](../src/processes.js#L525) | Reads local running process tables (Windows tasklist, Linux /proc, macOS ps) read-only to detect active AI harnesses and desktop apps. |
| `checkGitignoreLeaksAsync` | [src/project-audit.js#L1044](../src/project-audit.js#L1044) | Runs git, resolved outside the audited repository, with shell: false to list tracked and ignored local agent files. |
| `checkGitignoreLeaksSync` | [src/project-audit.js#L1118](../src/project-audit.js#L1118) | Runs git, resolved outside the audited repository, with shell: false to list tracked and ignored local agent files. |
| `publishNoReplace` | [src/publish-no-replace.js#L112](../src/publish-no-replace.js#L112) | Uses a bounded system helper and a native no-replace move to publish a complete sibling temp on filesystems without hard links. |
| `linkOrMoveNoReplaceAsync` | [src/publish-no-replace.js#L122](../src/publish-no-replace.js#L122) | Uses an asynchronous native no-replace move when the volume cannot publish a hard link. |
| `validateInstallAction` | [src/registry.js#L443](../src/registry.js#L443) | Validates remote registry install actions against an allowlisted package-manager grammar (npm, uv, cargo, winget, rustup, go, brew, flatpak) and derives deterministic labels. |
| `buildNativeLinuxPackageInstallAction` | [src/registry.js#L1943](../src/registry.js#L1943) | Builds the elevated (`sudo -n`) native package-manager install argv from fixed system paths and validated package names only. |
| `renderAnsiToPng` | [src/remote/ansi-render.js#L395](../src/remote/ansi-render.js#L395) | Launches a locally installed Edge/Chromium without a shell, on a private temporary profile, to rasterize an already home-path-redacted screen capture. |
| `spawnHeadlessRemoteProcess` | [src/remote/headless.js#L167](../src/remote/headless.js#L167) | Spawns a detached headless hm remote TUI child process with shell: false and waits for its private session descriptor. |
| `runSandboxForeground` | [src/remote/sandbox.js#L317](../src/remote/sandbox.js#L317) | Re-runs hm with shell: false and a sandbox-only environment, forwarding termination signals. |
| `execCapture` | [src/scanner.js#L370](../src/scanner.js#L370) | Runs a short probe command through captureSubprocess with a timeout and process-tree teardown. |
| `runSelfUpdate` | [src/self-update.js#L4007](../src/self-update.js#L4007) | Updates hm in place for verified git checkouts, release-installer archives, or global npm installs while refusing dirty trees, downgrades, and unmanaged directories. |
| `openSessionInTerminal` | [src/sessions.js#L1525](../src/sessions.js#L1525) | Spawns a terminal emulator with shell: false to resume a session in a new window or tab. |
| `terminateChildProcess` | [src/subprocess.js#L58](../src/subprocess.js#L58) | Terminates spawned child process trees using detached POSIX process-group SIGKILL or Windows taskkill /PID /T /F without PID-reuse hazards. |
| `killSurvivingProcessGroup` | [src/subprocess.js#L277](../src/subprocess.js#L277) | Sends SIGKILL to the surviving members of a detached POSIX process group. |
| `captureSubprocess` | [src/subprocess.js#L325](../src/subprocess.js#L325) | Spawns asynchronous child processes with shell: false, explicit argv, bounded stdout/stderr buffers, timeout/AbortSignal teardown, and signal-aware exit normalization. |
| `captureSubprocessSync` | [src/subprocess.js#L557](../src/subprocess.js#L557) | Spawns synchronous child processes with shell: false, explicit argv, bounded maxBuffer, timeout, and signal-aware exit normalization. |
| `isPosixForegroundTty` | [src/tui/handoff.js#L1086](../src/tui/handoff.js#L1086) | Runs ps with shell: false to check foreground terminal ownership. |
| `capturePosixTermios` | [src/tui/handoff.js#L1140](../src/tui/handoff.js#L1140) | Runs stty with shell: false to capture terminal settings. |
| `restorePosixTermios` | [src/tui/handoff.js#L1165](../src/tui/handoff.js#L1165) | Runs stty with shell: false to restore terminal settings. |
| `readPosixProcessTable` | [src/tui/handoff.js#L1188](../src/tui/handoff.js#L1188) | Reads the process table, running ps with shell: false when needed. |
| `startInteractiveHandoff` | [src/tui/handoff.js#L1437](../src/tui/handoff.js#L1437) | Spawns and supervises an interactive troubleshooting agent with shell: false.; Creates and removes a temporary status file for the supervised handoff. |
| `handleRunModalKeypress` | [src/tui/keypress/run-modal.js#L28](../src/tui/keypress/run-modal.js#L28) | Relaunches hm with the current Node executable and arguments, shell: false. |
| `applyUninstall` | [src/uninstall.js#L171](../src/uninstall.js#L171) | Runs the owning package manager's uninstall command (npm uninstall -g, uv tool uninstall, cargo uninstall, rustup component remove, brew uninstall [--cask], winget uninstall, scoop uninstall, flatpak uninstall --user) resolved outside the current checkout with shell: false, after the harness config and skill removals or harness config backup that follow one pre-mutation backup. |
| `killProcessTree` | [src/updater.js#L62](../src/updater.js#L62) | Terminates active streaming child processes and their process trees cleanly via taskkill /T /F on Windows or process-group signals on POSIX. |
| `runStreamingCommand` | [src/updater.js#L2223](../src/updater.js#L2223) | Executes package-manager, repair, or update commands with shell: false, Windows CWD-shadow protection, bash pipefail enforcement, and live streaming output. |
| `updateHostHarness` | [src/updater.js#L2542](../src/updater.js#L2542) | Executes a harness's configured host update command via runStreamingCommand (refused when offline mode is active). |
| `installDiscoverHarness` | [src/updater.js#L2566](../src/updater.js#L2566) | Executes an allowlisted Discover catalog install command via runStreamingCommand (refused when offline mode is active). |
| `updateWslHarness` | [src/updater.js#L2590](../src/updater.js#L2590) | Executes a harness update inside a specified WSL distribution via wsl.exe with bash pipefail wrapping (refused when offline mode is active). |
| `removeInstallAction` | [src/updater.js#L2759](../src/updater.js#L2759) | Uninstalls duplicate npm or standalone harness installations and cleans associated user PATH entries. |
| `resolveNpmGlobalPrefix` | [src/updater.js#L3041](../src/updater.js#L3041) | Runs `npm prefix -g` (read-only) through the same command resolution as the removal it checks. |
| `createOsPackageOwnerResolver` | [src/utilities.js#L821](../src/utilities.js#L821) | Executes read-only OS package ownership queries (dpkg -S, rpm -qf, pacman -Qoq, apk info --who-owns, port provides). |
| `runWindowsFileOperation` | [src/windows-file-operation.js#L9](../src/windows-file-operation.js#L9) | Runs a fixed file operation with system PowerShell in its install directory. File names travel as environment data. |
| `scanWslDistro` | [src/wsl.js#L837](../src/wsl.js#L837) | Executes the batched read-only bash probe inside a specified WSL distribution via wsl.exe and caches complete inventory results. |
| `terminateWslDistro` | [src/wsl.js#L1049](../src/wsl.js#L1049) | Terminates a single running WSL distribution via wsl.exe --terminate. |
| `shutdownWsl` | [src/wsl.js#L1070](../src/wsl.js#L1070) | Shuts down all running WSL2 distributions and the WSL2 lightweight VM via wsl.exe --shutdown. |

<a id="secret-redaction"></a>
## `secret-redaction` — Secret Redaction (21)

Single-pass scrubbing of credentials, PEM private keys, JWTs, URLs, auth headers, and config diff secrets.

| Symbol | Location | Boundary |
| --- | --- | --- |
| `redactActivityText` | [src/activity-log.js#L71](../src/activity-log.js#L71) | Redacts secrets, bearer tokens, API keys, URL credentials, environment assignments, and credential-file paths from every activity-log field before it is persisted or displayed. |
| `sanitizeActivityEntry` | [src/activity-log.js#L114](../src/activity-log.js#L114) | Allow-lists the activity-log schema and redacts summary, targets, error, and command fields so no unvetted key or raw value is written to or rendered from activity.jsonl. |
| `isProtectedBackupAuthPath` | [src/backup-path-rules.js#L49](../src/backup-path-rules.js#L49) | Identifies protected credential, auth, and private key paths excluded from backup snapshots and restores. |
| `redactErrorText` | [src/error-journal.js#L127](../src/error-journal.js#L127) | Redacts tokens, env values, credential-file paths, home paths, the OS user name, and the host name from error text before it is written to errors.jsonl or sent in a GitHub issue. |
| `sanitizeErrorEntry` | [src/error-journal.js#L290](../src/error-journal.js#L290) | Allow-lists the error-journal schema and re-redacts every text field on read and write so no unvetted key or raw value is stored in or rendered from errors.jsonl. |
| `buildErrorIssueDraft` | [src/error-upload.js#L75](../src/error-upload.js#L75) | Builds GitHub issue text only from already-redacted error-journal fields, re-redacting each field and neutralizing @-mentions and code fences. |
| `sanitizeInventoryForCache` | [src/inventory-cache.js#L213](../src/inventory-cache.js#L213) | Projects inventory rows onto a fixed allowlist of primitive display fields, dropping command specs, env vars, nested config objects, and secret-looking strings before anything is persisted. |
| `redactProxyUrl` | [src/net.js#L957](../src/net.js#L957) | Strips embedded username/password credentials from proxy URLs fail-closed before logging or error reporting. |
| `redactPemBlocks` | [src/redaction.js#L118](../src/redaction.js#L118) | Redacts PEM and OpenPGP private key blocks fail-closed, including truncated streams missing a BEGIN marker. |
| `redactJsonSecretValues` | [src/redaction.js#L173](../src/redaction.js#L173) | Redacts JSON secret field values (strings, scalars, arrays, objects) in linear time without regex backtracking. |
| `redactYamlSecretBlocks` | [src/redaction.js#L315](../src/redaction.js#L315) | Redacts YAML secret key lines and indented multiline continuation blocks fail-closed. |
| `redactUrlMatch` | [src/redaction.js#L381](../src/redaction.js#L381) | Redacts URL userinfo credentials, non-diagnostic query parameters, webhook capability paths, and URL fragments. |
| `redactStandaloneJwts` | [src/redaction.js#L470](../src/redaction.js#L470) | Redacts standalone three-part base64url JWT tokens in linear time. |
| `redactCliArgCredentials` | [src/redaction.js#L524](../src/redaction.js#L524) | Redacts credential values that follow secret-bearing CLI flags without touching already-redacted or placeholder values. |
| `redactClippedHomePaths` | [src/redaction.js#L625](../src/redaction.js#L625) | Screen captures only; matches fragments of the current home directory next to a clip edge. |
| `redactSensitiveOutput` | [src/redaction.js#L750](../src/redaction.js#L750) | Runs the full single-pass redaction pipeline stripping ANSI/control chars, home paths, PEM keys, JSON/YAML secrets, URLs, API tokens, auth headers, CLI flags, and JWTs. |
| `redactSecretsText` | [src/redaction.js#L817](../src/redaction.js#L817) | Applies single-pass secret redaction to arbitrary diagnostic or log text before display or export. |
| `redactRecordedPayload` | [src/remote/recorder.js#L76](../src/remote/recorder.js#L76) | Redacts remote input on ingest: typed/pasted text is dropped, keys entered into text fields are masked, and action values are secret- and home-path-redacted. |
| `maskStructuredSecrets` | [src/structured-redaction.js#L302](../src/structured-redaction.js#L302) | Masks env, header and secret-key values in JSON/JSONC/TOML/YAML config text by structure. |
| `redactStructuredConfigText` | [src/structured-redaction.js#L320](../src/structured-redaction.js#L320) | Returns config text safe to render: structural env/header masking plus regex secret redaction. |
| `getGithubApiAuthHeaders` | [src/versions.js#L927](../src/versions.js#L927) | Attaches optional GITHUB_TOKEN/GH_TOKEN bearer auth strictly to https://api.github.com requests unless opted out via HM_NO_GITHUB_AUTH=1 or useGithubToken=false, and refuses all other hosts or credentialed URLs. |

<a id="backup-store"></a>
## `backup-store` — Backup Store (11)

Content-addressable config snapshots, auth-file exclusions, atomic restores, deletion, and local exports.

| Symbol | Location | Boundary |
| --- | --- | --- |
| `runAutoBackup` | [src/auto-backup.js#L297](../src/auto-backup.js#L297) | Takes change-detected background snapshots without blocking, writing nothing when watched files are unchanged. |
| `undoCreation` | [src/backup-created-file.js#L44](../src/backup-created-file.js#L44) | Checks the generated file against its creation receipt before removing it during backup restore. |
| `isProtectedBackupAuthPath` | [src/backup-path-rules.js#L49](../src/backup-path-rules.js#L49) | Identifies protected credential, auth, and private key paths excluded from backup snapshots and restores. |
| `runRestoreWorker` | [src/backup-restore-worker.js#L22](../src/backup-restore-worker.js#L22) | Starts the packaged restore worker with shell disabled and a restricted environment. Snapshot contents travel through stdin. |
| `createBackupSnapshot` | [src/backup.js#L3344](../src/backup.js#L3344) | Captures an atomic content-addressable snapshot of eligible local configs under a store lock while excluding protected auth/credential files. |
| `restoreBackupSnapshot` | [src/backup.js#L4999](../src/backup.js#L4999) | Restores files atomically after a safety snapshot. Replaces destination links and junctions before writing and excludes protected auth paths. |
| `deleteBackupSnapshot` | [src/backup.js#L5328](../src/backup.js#L5328) | Validates snapshot IDs, rejects symlink targets, deletes snapshot metadata under store lock, and garbage-collects unreferenced blobs. |
| `exportBackupSnapshot` | [src/backup.js#L5535](../src/backup.js#L5535) | Exports snapshot contents to a validated local directory while rejecting UNC/root/home/symlink-escape destinations. |
| `importBackupSnapshot` | [src/backup.js#L5752](../src/backup.js#L5752) | Reads a local export directory without following symlinks, verifies every file hash, and writes blobs and one manifest into the backup store under its lock. |
| `cmdBackup` | [src/cli/backup.js#L116](../src/cli/backup.js#L116) | Dispatches CLI backup create, list, diff, restore, delete, prune, export, and import operations with confirmation and dry-run guards. |
| `createCheckedInstructionLink` | [src/doctor/dangling-links.js#L93](../src/doctor/dangling-links.js#L93) | Recreates a verified link by basename in a child process whose working directory matches the checked parent. |

<a id="config-writes"></a>
## `config-writes` — Config & File Writes (99)

Atomic file persistence, config.json mutations, symlink-safe remediation writes, and controlled cleanup.

| Symbol | Location | Boundary |
| --- | --- | --- |
| `openActivityFd` | [src/activity-log.js#L201](../src/activity-log.js#L201) | Opens activity.jsonl with O_NOFOLLOW on a single descriptor and fstat-validates it (regular file, single link, owned by the current user, mode 0600) so symlinks, FIFOs, and hard links are refused without a check-then-use race. |
| `appendActivity` | [src/activity-log.js#L290](../src/activity-log.js#L290) | Appends one redacted JSON line to <configDir>/activity.jsonl through a single O_APPEND\|O_NOFOLLOW descriptor (0600), and while holding an O_EXCL writer lock atomically rewrites the file when it would exceed 500 entries or 512 KiB; writes nothing when activityLogEnabled is false. |
| `readActivityLog` | [src/activity-log.js#L363](../src/activity-log.js#L363) | Reads activity.jsonl through a single O_NOFOLLOW descriptor, refuses symlinks and non-regular files, and re-sanitizes every record before it is returned. |
| `clearActivityLog` | [src/activity-log.js#L416](../src/activity-log.js#L416) | Deletes <configDir>/activity.jsonl with unlink (never following a symlink to its target) for the explicit hm log --clear command, under the writer lock so an in-flight rotation cannot restore the deleted records. |
| `reapAbandonedStages` | [src/atomic-stage.js#L268](../src/atomic-stage.js#L268) | Removes sibling temp files for the same destination after their local writer exits. |
| `applyRestore` | [src/backup-restore-io.js#L103](../src/backup-restore-io.js#L103) | Writes relative to a pinned parent directory. Rechecks link identity before replacement and live file contents before atomic publication. |
| `restoreBackupSnapshot` | [src/backup.js#L4999](../src/backup.js#L4999) | Restores files atomically after a safety snapshot. Replaces destination links and junctions before writing and excludes protected auth paths. |
| `resolveSafeSavePath` | [src/cli/bug-report.js#L39](../src/cli/bug-report.js#L39) | Validates local output paths for hm bug-report --save, rejecting UNC/WSL paths, directories, and symlinked files or parent directories. |
| `persistConfigOrFail` | [src/cli/config.js#L125](../src/cli/config.js#L125) | Persists CLI config mutations via saveConfigSafe and reports structured write failures. |
| `isSafePurgeDir` | [src/cli/config.js#L143](../src/cli/config.js#L143) | Verifies that hm config purge targets only an owned harness-mgr directory and never a root, home, or symlinked path. |
| `cmdLog` | [src/cli/log.js#L44](../src/cli/log.js#L44) | Implements hm log: prints the re-sanitized activity log (text or JSON) and deletes activity.jsonl only for --clear after an interactive confirmation or an explicit --yes. |
| `withCliActivity` | [src/cli/shared.js#L1942](../src/cli/shared.js#L1942) | Wraps mutating CLI commands so each appends one secret-redacted record to activity.jsonl; an append failure never changes the command result or exit code. |
| `loadConfig` | [src/config.js#L949](../src/config.js#L949) | Reads config.json and performs one-time legacy harness-manager directory migration when no explicit config directory override is provided. |
| `saveConfigSafe` | [src/config.js#L1380](../src/config.js#L1380) | Validates and atomically persists partial config.json updates with symlink traversal protection and structured error reporting. |
| `replaceConfigSafe` | [src/config.js#L1394](../src/config.js#L1394) | Atomically replaces config.json with a normalized full configuration object without preserving stale or unknown keys. |
| `applyDuplicateParagraphFix` | [src/doctor-fix-dup-paragraph.js#L454](../src/doctor-fix-dup-paragraph.js#L454) | Backs up, re-checks hashes, then atomically rewrites, deletes, or symlinks the planned instruction files. |
| `verifyNoSymlinkedAncestors` | [src/doctor-fixers.js#L595](../src/doctor-fixers.js#L595) | Verifies that a mutation target and all ancestors inside a trusted root contain no symlinks or junctions and stay within the root realpath. |
| `applyHookCrlfFix` | [src/doctor-fixers.js#L1054](../src/doctor-fixers.js#L1054) | Atomically rewrites a hook script with LF line endings. |
| `applyPathHygieneFix` | [src/doctor-fixers.js#L1542](../src/doctor-fixers.js#L1542) | Writes a 0600 backup of the user PATH before replacing it. |
| `applyStaleLockFix` | [src/doctor-fixers.js#L1732](../src/doctor-fixers.js#L1732) | Deletes a lockfile after re-checking that it is stale. |
| `applyMcpWindowsFix` | [src/doctor-fixers.js#L3362](../src/doctor-fixers.js#L3362) | Atomically rewrites an MCP config file with the planned Windows command wrapper. |
| `applySkillDuplicateFix` | [src/doctor-fixers.js#L3741](../src/doctor-fixers.js#L3741) | Replaces a duplicate skill directory with a link to the canonical copy, or deletes it, with rollback. |
| `removeEmptiedParentDirs` | [src/doctor-fixers.js#L4292](../src/doctor-fixers.js#L4292) | Removes only parent directories that a prune left empty. |
| `applyStateBloatFix` | [src/doctor-fixers.js#L4421](../src/doctor-fixers.js#L4421) | Deletes planned stale state files and atomically writes the related records. |
| `applyLspUnwiredFix` | [src/doctor-fixers.js#L5062](../src/doctor-fixers.js#L5062) | Adds a catalog language server to the OpenCode and Claude Code LSP configs after a strict pre-mutation backup; never replaces a different existing entry. |
| `acquireHmCleanupLock` | [src/doctor-fixers.js#L7211](../src/doctor-fixers.js#L7211) | Creates, reclaims, and removes the exclusive lockfile for shadowed hm install cleanup. |
| `executeHmShadowedFixLocked` | [src/doctor-fixers.js#L7301](../src/doctor-fixers.js#L7301) | Deletes shadowed hm install files and directories after confirmation-time safety checks.; Runs package-manager or elevated removal commands with shell: false for shadowed hm installs. |
| `applySkillDriftResolutions` | [src/doctor-fixers.js#L7874](../src/doctor-fixers.js#L7874) | Replaces stale skill copies with a link to, or a copy of, the canonical skill after a verified backup. |
| `createSkillHarnessLink` | [src/doctor-fixers.js#L7887](../src/doctor-fixers.js#L7887) | Creates a skill link or copy in a trusted harness skill root; never overwrites an existing entry. |
| `applyDoctorFix` | [src/doctor-fixers.js#L8028](../src/doctor-fixers.js#L8028) | Executes planned Doctor remediations (config rewrites, chmod 0600 auth fixes, CRLF stripping, PATH cleanup, and lock removal) with pre-mutation backups. |
| `applyDanglingFix` | [src/doctor/fix-instruction-findings.js#L139](../src/doctor/fix-instruction-findings.js#L139) | Removes only a dangling instruction symlink whose identity and link target still match the snapshot. |
| `applyText` | [src/doctor/fix-text.js#L106](../src/doctor/fix-text.js#L106) | Rechecks the source and target around a verified backup before atomically publishing a 0600 Doctor edit. |
| `silencePathCheck` | [src/doctor/path-check.js#L50](../src/doctor/path-check.js#L50) | Atomically writes silenced install-set fingerprints to <configDir>/path-check.json (mode 0600). |
| `replaceExisting` | [src/doctor/replace-existing.js#L44](../src/doctor/replace-existing.js#L44) | Uses a system tool for atomic replacement and retains the displaced file until its identity and contents match the preview. |
| `withDotfilesLock` | [src/dotfiles.js#L749](../src/dotfiles.js#L749) | Creates and removes the exclusive <configDir>/dotfiles.lock file that serializes dotfiles mutations. |
| `saveDotfilesState` | [src/dotfiles.js#L1008](../src/dotfiles.js#L1008) | Atomically writes <configDir>/dotfiles-state.json with mode 0600. |
| `copyDirectorySafe` | [src/dotfiles.js#L3187](../src/dotfiles.js#L3187) | Creates directories and atomically writes each file of a validated tree into the target without following symlinks. |
| `removeExistingTarget` | [src/dotfiles.js#L3232](../src/dotfiles.js#L3232) | Deletes an existing file, symlink, junction, or directory at a link target before re-linking. |
| `writeFileExclusive` | [src/dotfiles.js#L3374](../src/dotfiles.js#L3374) | Creates a file with the wx flag so it never replaces an existing file, removing it again on a failed write. |
| `createLinkAt` | [src/dotfiles.js#L3410](../src/dotfiles.js#L3410) | Creates a symlink, junction, or exclusive copy at a dotfile target path. |
| `removeCreatedCopy` | [src/dotfiles.js#L3493](../src/dotfiles.js#L3493) | Removes a partial directory copy that this link attempt created. |
| `restoreAside` | [src/dotfiles.js#L3513](../src/dotfiles.js#L3513) | Moves a set-aside original back to its target path without overwriting a newer file. |
| `publishStagedExclusive` | [src/dotfiles.js#L3586](../src/dotfiles.js#L3586) | Moves a staged replacement into a target path only while that path is empty. |
| `applyCrossPlatformLink` | [src/dotfiles.js#L3649](../src/dotfiles.js#L3649) | Creates parent directories and replaces an allowlisted host target with a link or copy, setting the original aside first. |
| `exportDotfiles` | [src/dotfiles.js#L4096](../src/dotfiles.js#L4096) | Writes allowlisted, secret-redacted agent dotfiles into the chosen export directory. |
| `unlinkDotfilesUnlocked` | [src/dotfiles.js#L4690](../src/dotfiles.js#L4690) | Renames hm-managed link targets aside, removes them, and restores the originals. |
| `syncWslDotfiles` | [src/dotfiles.js#L5882](../src/dotfiles.js#L5882) | Writes allowlisted, redacted host dotfiles into WSL distros, backing up replaced files inside the distro; never mutates host files. |
| `protectDotfilesSource` | [src/dotfiles.js#L6155](../src/dotfiles.js#L6155) | Writes a managed .gitignore block and an optional .git/hooks/pre-commit file inside the dotfiles source repository. |
| `readErrorJournal` | [src/error-journal.js#L466](../src/error-journal.js#L466) | Reads errors.jsonl through a single O_NOFOLLOW descriptor, refuses symlinks, hard links, foreign-owned and non-regular files, and re-sanitizes every record before it is returned. |
| `updateErrorJournal` | [src/error-journal.js#L494](../src/error-journal.js#L494) | Rewrites <configDir>/errors.jsonl atomically with mode 0600 while holding an O_EXCL writer lock, keeping at most 200 redacted records. |
| `recordError` | [src/error-journal.js#L534](../src/error-journal.js#L534) | Records one redacted, fingerprinted error in errors.jsonl (0600), merging repeats into one record; writes nothing when errorJournalEnabled is false or under an unisolated test runner. |
| `patchErrorEntries` | [src/error-journal.js#L601](../src/error-journal.js#L601) | Updates the state and linked GitHub issue fields of existing errors.jsonl records through the locked atomic rewrite. |
| `clearErrorJournal` | [src/error-journal.js#L623](../src/error-journal.js#L623) | Deletes <configDir>/errors.jsonl with unlink (never following a symlink) for the explicit hm errors clear command, under the writer lock. |
| `acquireWriterLock` | [src/file-lock.js#L245](../src/file-lock.js#L245) | Creates, removes, and takes over stale lock files beside activity.jsonl and config.json with O_CREAT\|O_EXCL, deleting only a lock it owns or has verified as abandoned. |
| `writeFileAtomic` | [src/fs-safe.js#L116](../src/fs-safe.js#L116) | Atomically writes files via exclusive sibling temp files (O_CREAT\|O_EXCL), explicit POSIX mode 0600, fsync, and bounded Windows rename retries. |
| `tryCreateLockFile` | [src/fs-safe.js#L552](../src/fs-safe.js#L552) | Creates an exclusive 0600 PID lockfile and removes it again if the owner record cannot be written. |
| `releaseFileLock` | [src/fs-safe.js#L588](../src/fs-safe.js#L588) | Removes a PID lockfile only when its owner record matches this process and token. |
| `loadInventoryCache` | [src/inventory-cache.js#L363](../src/inventory-cache.js#L363) | Reads `<configDir>/inventory-cache.json` through a single O_NOFOLLOW file descriptor (fstat-checked regular file, owner match, 2 MB cap) and re-applies the display-field allowlist to the parsed content. |
| `saveInventoryCache` | [src/inventory-cache.js#L411](../src/inventory-cache.js#L411) | Writes allowlisted inventory display metadata to `<configDir>/inventory-cache.json` via an exclusive temp file, mode 0600, fsync, and atomic rename; refuses to write when any key or value looks sensitive. |
| `invalidateInventoryCache` | [src/inventory-cache.js#L453](../src/inventory-cache.js#L453) | Unlinks `<configDir>/inventory-cache.json`, or atomically rewrites it (mode 0600) without the invalidated buckets or item IDs. |
| `clearLocalCachesAndActivityLog` | [src/local-data.js#L239](../src/local-data.js#L239) | Validates config, cache, and protected backup roots before deleting hm-owned local cache files and activity.jsonl without following symlinks while preserving config.json, themes, and backups. |
| `writeLspConfigFile` | [src/lsp-install.js#L308](../src/lsp-install.js#L308) | Writes one planned OpenCode or Claude Code LSP config file inside `root` with an atomic, hash-checked 0600 replace; refuses symlinked targets. |
| `applyMcpInstallPlan` | [src/mcp-install.js#L241](../src/mcp-install.js#L241) | Writes MCP server entries into user-level harness configs (~/.claude.json, ~/.codex/config.toml, ~/.gemini/settings.json, ~/.cursor/mcp.json, ~/.config/opencode/opencode.json) with hash-guarded atomic 0600 writes after one pre-mutation backup; env values are written only as ${VAR} references. |
| `runMcpConfigure` | [src/mcp-install.js#L367](../src/mcp-install.js#L367) | Registers a catalog MCP server into the selected user-level harness configs after one #259 pre-mutation snapshot; never replaces an existing same-name entry without force and never writes env values. |
| `applyMcpUninstallPlan` | [src/mcp-install.js#L469](../src/mcp-install.js#L469) | Removes catalog MCP server entries from user-level harness configs (~/.claude.json, ~/.codex/config.toml, ~/.gemini/settings.json, ~/.cursor/mcp.json, ~/.config/opencode/opencode.json) with hash-guarded atomic 0600 writes after one pre-mutation backup; unrelated entries and settings are kept. |
| `writeNodeLtsCache` | [src/node-runtime.js#L428](../src/node-runtime.js#L428) | Atomically writes the sanitized node-lts.json Active LTS cache (mode 0600) under the hm cache directory. |
| `ensureSafeTargetDir` | [src/platform.js#L122](../src/platform.js#L122) | Creates a 0700 migration target directory. |
| `tryReclaimStaleBackupLockLocal` | [src/platform.js#L227](../src/platform.js#L227) | Writes a reclaim marker and deletes a stale backup migration lock. |
| `acquireExclusiveBackupMigrationLock` | [src/platform.js#L315](../src/platform.js#L315) | Creates the exclusive backup migration lockfile. |
| `copyFileSingleFdNoFollow` | [src/platform.js#L363](../src/platform.js#L363) | Copies one file into place without following symlinks. |
| `copyDirNoFollowSafe` | [src/platform.js#L519](../src/platform.js#L519) | Recursively copies a directory without following symlinks. |
| `migrateLegacyDirPair` | [src/platform.js#L592](../src/platform.js#L592) | Moves a legacy hm directory to its new location and removes the emptied source. |
| `publishNoReplace` | [src/publish-no-replace.js#L112](../src/publish-no-replace.js#L112) | Uses a bounded system helper and a native no-replace move to publish a complete sibling temp on filesystems without hard links. |
| `writeCachedRemoteRegistry` | [src/registry.js#L1264](../src/registry.js#L1264) | Atomically writes schema-validated remote registry snapshots to per-URL SHA-256 cache files with mode 0600 and bounded cache pruning. |
| `writeSessionDescriptor` | [src/remote/protocol.js#L168](../src/remote/protocol.js#L168) | Writes local remote session descriptor files atomically with mode 0600 inside a private 0700/ACL-protected session directory. |
| `removeVerifiedEntry` | [src/remove-verified-entry.js#L14](../src/remove-verified-entry.js#L14) | Moves a single entry to a private sibling directory, verifies it before unlink, and preserves concurrent replacements. |
| `pruneHarnessCache` | [src/sessions.js#L1042](../src/sessions.js#L1042) | Deletes entries only inside the designated cache subdirectories of a harness. |
| `writeMacCommandLauncher` | [src/sessions.js#L1487](../src/sessions.js#L1487) | Writes a private, self-deleting launcher script to a temporary directory. |
| `applySkillDriftPlans` | [src/skill-drift.js#L769](../src/skill-drift.js#L769) | Replaces stale skill directories with a link to, or a copy of, the canonical skill after a verified backup. |
| `placeSkillLink` | [src/skill-drift.js#L940](../src/skill-drift.js#L940) | Creates a skill link or copy in a trusted harness skill root; never overwrites an existing entry. |
| `applySkillHarnessLinks` | [src/skill-install.js#L297](../src/skill-install.js#L297) | Links catalog skills into harness skill roots; replaced copies are backed up first. |
| `applySkillUninstallPlan` | [src/skill-uninstall.js#L256](../src/skill-uninstall.js#L256) | Deletes ~/.agents/skills/<name> trees and the harness skill links that point at them, and rewrites ~/.agents/.skill-lock.json atomically with mode 0600, after one pre-mutation backup; separate copies and foreign links are kept. |
| `saveCanonicalStatusline` | [src/statusline/model.js#L303](../src/statusline/model.js#L303) | Atomically writes the canonical statusline.json in the hm config directory with mode 0600. |
| `saveState` | [src/statusline/sync.js#L103](../src/statusline/sync.js#L103) | Atomically writes statusline-sync-state.json (fragment hashes only) with mode 0600. |
| `syncStatuslines` | [src/statusline/sync.js#L219](../src/statusline/sync.js#L219) | Rewrites only the statusline key of harness configs after a pre-mutation backup, hash-guarded and atomic with mode 0600; refuses symlinked targets. |
| `recoverStaleBaselinesLock` | [src/sync/drift-store.js#L526](../src/sync/drift-store.js#L526) | Removes a stale sync baseline lock while holding an exclusive recovery marker. |
| `withBaselinesLock` | [src/sync/drift-store.js#L570](../src/sync/drift-store.js#L570) | Creates and removes the exclusive lockfile next to sync-baselines.json. |
| `updateSyncBaselines` | [src/sync/drift-store.js#L671](../src/sync/drift-store.js#L671) | Atomically merges baseline updates into sync-baselines.json under the lock. |
| `saveSyncBaselines` | [src/sync/drift-store.js#L737](../src/sync/drift-store.js#L737) | Atomically writes sync-baselines.json with mode 0600 and a size cap. |
| `writeManagedFileAtomic` | [src/sync/drift-store.js#L979](../src/sync/drift-store.js#L979) | Atomically writes a managed file inside the project root and rejects symlink escapes. |
| `deleteOrphanedRulesTarget` | [src/sync/rules-managed.js#L310](../src/sync/rules-managed.js#L310) | Deletes a pruned rules target only after a hash and identity recheck; the final unlink is by path, so a same-directory writer racing it can still swap the file. |
| `recordTuiActivity` | [src/tui/actions/activity.js#L63](../src/tui/actions/activity.js#L63) | Appends one secret-redacted TUI activity record to activity.jsonl (honoring activityLogEnabled) and never throws into the TUI event loop. |
| `createCleanupActions` | [src/tui/actions/cleanup.js#L60](../src/tui/actions/cleanup.js#L60) | Deletes duplicate skill directories and stale lockfiles after confirmation and safety re-checks. |
| `dismissRecordedError` | [src/tui/actions/error-inbox.js#L169](../src/tui/actions/error-inbox.js#L169) | Marks the selected recorded error dismissed in errors.jsonl so it is never uploaded. |
| `startInteractiveHandoff` | [src/tui/handoff.js#L1437](../src/tui/handoff.js#L1437) | Spawns and supervises an interactive troubleshooting agent with shell: false.; Creates and removes a temporary status file for the supervised handoff. |
| `runUninstall` | [src/uninstall.js#L311](../src/uninstall.js#L311) | Uninstalls one catalog MCP server, skill, utility, LSP, desktop app or harness after a required pre-mutation backup; refuses hm itself. |
| `cleanLeftoverArtifacts` | [src/updater.js#L3250](../src/updater.js#L3250) | Deletes approved leftover .old/.broken backup binaries while retaining the newest rollback copy unless purged. |
| `writeVersionCache` | [src/versions.js#L427](../src/versions.js#L427) | Sanitizes and atomically writes version-cache.json with mode 0600. |
| `saveWslDistroCache` | [src/wsl.js#L276](../src/wsl.js#L276) | Atomically writes the WSL distro inventory cache file. |

<a id="wsl-probe"></a>
## `wsl-probe` — WSL Probing (10)

Read-only WSL distro enumeration, batched Linux inventory probes, and explicit distro termination/shutdown.

| Symbol | Location | Boundary |
| --- | --- | --- |
| `listWslDistrosResolved` | [src/dotfiles.js#L5005](../src/dotfiles.js#L5005) | Runs the resolved wsl.exe --list --verbose without starting stopped distros. |
| `probeWslDistroDotfiles` | [src/dotfiles.js#L5430](../src/dotfiles.js#L5430) | Runs a read-only dotfile probe inside one WSL distro through the resolved wsl.exe with shell: false. |
| `partitionWslPathDirs` | [src/inventory-cache.js#L636](../src/inventory-cache.js#L636) | Classifies PATH entries by string pattern only (`/mnt/<drive>`); performs no filesystem access. |
| `updateWslHarness` | [src/updater.js#L2590](../src/updater.js#L2590) | Executes a harness update inside a specified WSL distribution via wsl.exe with bash pipefail wrapping (refused when offline mode is active). |
| `listWslDistros` | [src/wsl.js#L333](../src/wsl.js#L333) | Runs wsl.exe --list --verbose read-only to enumerate WSL distributions and running states without waking stopped WSL2 VMs. |
| `buildWslProbeScript` | [src/wsl.js#L383](../src/wsl.js#L383) | Builds a bounded read-only bash inventory script from allowlisted catalog binary names for probing inside a WSL distro. |
| `scanWslDistro` | [src/wsl.js#L837](../src/wsl.js#L837) | Executes the batched read-only bash probe inside a specified WSL distribution via wsl.exe and caches complete inventory results. |
| `scanRunningWslDistros` | [src/wsl.js#L1007](../src/wsl.js#L1007) | Probes only already-running WSL distributions and returns cached results for stopped distros without starting stopped VMs. |
| `terminateWslDistro` | [src/wsl.js#L1049](../src/wsl.js#L1049) | Terminates a single running WSL distribution via wsl.exe --terminate. |
| `shutdownWsl` | [src/wsl.js#L1070](../src/wsl.js#L1070) | Shuts down all running WSL2 distributions and the WSL2 lightweight VM via wsl.exe --shutdown. |

<a id="self-update"></a>
## `self-update` — Self-Update (3)

Install-mode classification, release version checks, and verified in-place upgrades for git, release, and npm installs.

| Symbol | Location | Boundary |
| --- | --- | --- |
| `detectInstallMode` | [src/self-update.js#L295](../src/self-update.js#L295) | Classifies the active hm installation (git, homebrew, release, global npm, or manual) using checkout, Cellar, and release ownership markers. |
| `checkSelfUpdate` | [src/self-update.js#L476](../src/self-update.js#L476) | Queries npm registry or GitHub Releases (with anonymous fallback and redirect probe) for newer hm versions and caches results locally. |
| `runSelfUpdate` | [src/self-update.js#L4007](../src/self-update.js#L4007) | Updates hm in place for verified git checkouts, release-installer archives, or global npm installs while refusing dirty trees, downgrades, and unmanaged directories. |

<a id="remote-control"></a>
## `remote-control` — Remote Control (19)

Opt-in local IPC and HTTP(S) TUI debug server, constant-time bearer auth, headless spawning, and client RPC.

| Symbol | Location | Boundary |
| --- | --- | --- |
| `dispatchCommand` | [src/cli/dispatch.js#L347](../src/cli/dispatch.js#L347) | Parses CLI/TUI startup flags, forwards opt-in remote-control server options to runTui, and dispatches subcommands. |
| `cmdRemote` | [src/cli/remote.js#L305](../src/cli/remote.js#L305) | Dispatches hm remote client subcommands (refused under the kill-switch), sanitizes all server-returned text, withholds spawn tokens unless --show-token, and replays only confirmed navigation steps against headless sessions. |
| `renderAnsiToPng` | [src/remote/ansi-render.js#L395](../src/remote/ansi-render.js#L395) | Launches a locally installed Edge/Chromium without a shell, on a private temporary profile, to rasterize an already home-path-redacted screen capture. |
| `createMutationGate` | [src/remote/capability.js#L65](../src/remote/capability.js#L65) | Refuses every host-mutating TUI action that originates from remote input (config writes, installs, updates, uninstalls, Doctor fixers, backup changes, agent and shell launches, external opens, GitHub issue creation) with MUTATION_FORBIDDEN unless the session was started with --remote-allow-mutations, which audit-logs each one. |
| `callRemote` | [src/remote/client.js#L477](../src/remote/client.js#L477) | Sends authenticated JSON-RPC commands to a local IPC pipe/socket or remote HTTP(S) hm debug server. |
| `watchRemoteEvents` | [src/remote/client.js#L643](../src/remote/client.js#L643) | Subscribes to authenticated NDJSON event streams from a local IPC or remote HTTP(S) hm instance. |
| `runHeadlessRemoteTui` | [src/remote/headless.js#L49](../src/remote/headless.js#L49) | Runs an interactive hm TUI on virtual TTY streams with opt-in remote control attached. |
| `spawnHeadlessRemoteProcess` | [src/remote/headless.js#L167](../src/remote/headless.js#L167) | Spawns a detached headless hm remote TUI child process with shell: false and waits for its private session descriptor. |
| `getRemoteDisableReason` | [src/remote/policy.js#L27](../src/remote/policy.js#L27) | Hard kill-switch: HM_NO_REMOTE (non-overridable), remoteControlEnabled: false, or an unparseable config.json disables every remote server and client entry point. |
| `verifyTokenConstantTime` | [src/remote/protocol.js#L104](../src/remote/protocol.js#L104) | Performs constant-time SHA-256 bearer token verification via crypto.timingSafeEqual so token length and bytes never leak via timing. |
| `writeSessionDescriptor` | [src/remote/protocol.js#L168](../src/remote/protocol.js#L168) | Writes local remote session descriptor files atomically with mode 0600 inside a private 0700/ACL-protected session directory. |
| `readTrustedSessionDescriptor` | [src/remote/protocol.js#L291](../src/remote/protocol.js#L291) | Accepts an explicit session descriptor only as the current user's private regular file (POSIX O_NOFOLLOW + fstat) or from the remote session directory with a trusted owner chain (Windows). |
| `redactRecordedPayload` | [src/remote/recorder.js#L76](../src/remote/recorder.js#L76) | Redacts remote input on ingest: typed/pasted text is dropped, keys entered into text fields are masked, and action values are secret- and home-path-redacted. |
| `createSandbox` | [src/remote/sandbox.js#L79](../src/remote/sandbox.js#L79) | Creates a private temporary root for a sandbox session and removes only a root carrying its own owner marker. |
| `startRemoteControlServer` | [src/remote/server.js#L383](../src/remote/server.js#L383) | Starts the opt-in IPC and HTTP(S) TUI debug server (refused under the kill-switch) with 256-bit bearer auth, browser and foreign-Host blocking, TLS 1.2+ LAN binds (insecure LAN is read-only, private-source only, and expires), rate, connection, subscriber and wait caps, 64 KiB body caps, and secret-redacted outputs. |
| `startIsolatedSession` | [src/remote/soak-session.js#L89](../src/remote/soak-session.js#L89) | Spawns a headless hm session with a temporary home/config/cache; the soak run and the UX gallery sweep send it navigation, modal, and resize requests only. |
| `runTrustedPowerShell` | [src/remote/win-security.js#L73](../src/remote/win-security.js#L73) | Spawns `<kernel SystemRoot>\\System32\\WindowsPowerShell\\v1.0\\powershell.exe` (shell: false, -NoProfile, timeout) to read Windows owner SIDs and named-pipe server identity. |
| `assertWindowsPipeServerIdentity` | [src/remote/win-security.js#L232](../src/remote/win-security.js#L232) | Verifies a Windows named-pipe server's process ID and owning user SID against the session before the client sends its bearer token. |
| `verifyWindowsPipeServerIdentity` | [src/remote/win-security.js#L357](../src/remote/win-security.js#L357) | Verifies, through a long-lived trusted-root PowerShell helper, that a Windows named pipe's server is the session process and runs as the current user before the client sends its bearer token. |

## Reserved / Zero-Entrypoint Domains

- `telemetry`: 0 annotated entrypoints. Reserved domain for future opt-in telemetry boundaries (zero runtime entrypoints in the current codebase).
