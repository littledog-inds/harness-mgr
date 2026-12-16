<!-- Generated deterministically by scripts/generate-trust-index.mjs - do not edit manually. -->
<!-- Regenerate: npm run trust:generate | Verify: npm run trust:check -->

# Trust & Security-Boundary Code Index

[README](../README.md) › Trust index

Open a source file and search for the named symbol to read its boundary.
Add `@feature <domain>` and `@boundary <description>` to the declaration when a boundary changes.
Run `npm run trust:generate` to update this index. CI checks it with `npm run trust:check`.

[`network`](#network) · [`subprocess`](#subprocess) · [`secret-redaction`](#secret-redaction) · [`backup-store`](#backup-store) · [`config-writes`](#config-writes) · [`wsl-probe`](#wsl-probe) · [`self-update`](#self-update) · [`remote-control`](#remote-control) · [`telemetry`](#telemetry)

<a id="network"></a>
## `network` - Network

Outbound HTTP(S) requests, proxy/NO_PROXY routing, remote registry fetches, and API metadata probes.

### [`src/bug-report.js`](../src/bug-report.js)

| Symbol | Boundary |
| --- | --- |
| `submitBugReportViaGh` | Submits a secret-redacted bug report to GitHub via gh issue create with shell: false and body piped over stdin. |

### [`src/cli/errors.js`](../src/cli/errors.js)

| Symbol | Boundary |
| --- | --- |
| `cmdErrors` | Implements hm errors: reads the redacted error journal, refreshes linked GitHub issue status through gh, files new errors as issues only after confirmation or --yes, and dismisses or clears records on request. |

### [`src/cli/refresh.js`](../src/cli/refresh.js)

| Symbol | Boundary |
| --- | --- |
| `runScopedRefresh` | `hm refresh <id>` fetches that one install's latest upstream version; `hm refresh --local` and `hm refresh <id> --local` open no socket. |

### [`src/discover-subscriptions.js`](../src/discover-subscriptions.js)

| Symbol | Boundary |
| --- | --- |
| `fetchAndValidateFeed` | Fetches a single subscribed Discover feed over HTTPS with offline gating, timeout, 256 KiB byte cap, and strict schema validation. |
| `refreshSubscribedFeeds` | Refreshes only subscribed remote/custom Discover feeds with partial-failure isolation and offline fallback. |
| `validateAndAddCustomFeed` | Validates a custom feed URL over HTTPS against the Feed JSON schema before caching and writing config.json (0600). |

### [`src/doctor-bundle.js`](../src/doctor-bundle.js)

| Symbol | Boundary |
| --- | --- |
| `uploadImportedBundleItems` | Files deduplicated GitHub issues from an imported strictly redacted offline bundle through #675's uploadErrorBatch and gh issue search/create (shell: false). |

### [`src/error-upload.js`](../src/error-upload.js)

| Symbol | Boundary |
| --- | --- |
| `refreshErrorStatuses` | Queries GitHub issue status for linked error-journal records through gh (shell: false) and caches the result in errors.jsonl; makes no request in offline mode. |
| `uploadErrorBatch` | Creates GitHub issues for redacted error-journal records via gh issue create (shell: false, body over stdin), searches open issues by fingerprint first, and records each issue number in errors.jsonl immediately. |

### [`src/feed-schema.js`](../src/feed-schema.js)

| Symbol | Boundary |
| --- | --- |
| `validateFeedPayload` | Validates untrusted discovery feed JSON payloads against the versioned Feed JSON schema, HTTPS host allowlist, 256 KiB byte cap, ANSI/control-char restrictions, and secret/injection guards. |

### [`src/knowledge-schema.js`](../src/knowledge-schema.js)

| Symbol | Boundary |
| --- | --- |
| `validateKnowledgePack` | Reject unsafe knowledge fields before caching or applying version overrides. |

### [`src/knowledge.js`](../src/knowledge.js)

| Symbol | Boundary |
| --- | --- |
| `refreshRemoteKnowledge` | Fetch a declarative pack over HTTPS with at most three checked redirects and a 512 KiB streaming cap. Cache only validated compatible bytes. |

### [`src/leak-audit.js`](../src/leak-audit.js)

| Symbol | Boundary |
| --- | --- |
| `sendLeakAuditBatch` | Sends already-redacted candidate lines to https://api.typesafe.ai/v1/systemone through fetchWithNetPolicy strictly when opted in via TYPESAFE_API_KEY and not in offline mode, with redirect: 'error', proxy routing, bounded response size, and linked timeout. |

### [`src/net.js`](../src/net.js)

| Symbol | Boundary |
| --- | --- |
| `fetchWithNetPolicy` | Executes outbound HTTP(S) requests with --offline/HM_OFFLINE/offlineMode kill-switch enforcement, --trace-net/HM_DEBUG_NET redacted stderr tracing, timeout linking, proxy/NO_PROXY routing, redirect header stripping, response size caps, and error credential redaction. |
| `redactProxyUrl` | Strips embedded username/password credentials from proxy URLs fail-closed before logging or error reporting. |
| `resolveProxyUrl` | Reads HTTP(S)_PROXY/ALL_PROXY/NO_PROXY environment variables and validates http(s) proxy URLs without leaking credentials. |

### [`src/node-runtime.js`](../src/node-runtime.js)

| Symbol | Boundary |
| --- | --- |
| `getNodeLtsInfo` | Fetches https://nodejs.org/dist/index.json via fetchWithNetPolicy (honors --offline and --timeout) and reuses a cached copy for 24 h; the cache holds the Active LTS summary and the latest version per major. |

### [`src/node-tarball-update.js`](../src/node-tarball-update.js)

| Symbol | Boundary |
| --- | --- |
| `updateNodeTarball` | Downloads the exact official Node.js release archive and SHA-256 manifest over HTTPS without redirects. Extracts only after checksum verification.; Stages under the user's .local/share, preserves the old install, and replaces owned .local/bin symlinks by rename with rollback. |

### [`src/probes/mcp-http.js`](../src/probes/mcp-http.js)

| Symbol | Boundary |
| --- | --- |
| `probeHttpMcpServer` | Performs opt-in HTTP/SSE JSON-RPC MCP initialize and tools/list probes with timeout enforcement and redacted error reporting. |

### [`src/registry.js`](../src/registry.js)

| Symbol | Boundary |
| --- | --- |
| `refreshRemoteRegistry` | Fetches remote Discover registry JSON over HTTPS-only with manual redirect checks, 512 KiB streaming byte cap, schema validation, and per-URL atomic caching. |
| `validateInstallAction` | Validates remote registry install actions against an allowlisted package-manager grammar (npm, uv, cargo, winget, rustup, go, brew, flatpak) and derives deterministic labels. |
| `validateRegistryPayload` | Validates and sanitizes untrusted remote or bundled Discover registry JSON payloads, enforcing canonical sub-category allowlists, safe worksWith/pairsWith tokens, ANSI/control stripping, and rejecting unsafe URLs or install actions. |

### [`src/remote/server.js`](../src/remote/server.js)

| Symbol | Boundary |
| --- | --- |
| `startRemoteControlServer` | Starts the opt-in IPC and HTTP(S) TUI debug server (refused under the kill-switch) with 256-bit bearer auth, browser and foreign-Host blocking, TLS 1.2+ LAN binds (insecure LAN is read-only, private-source only, and expires), rate, connection, subscriber and wait caps, 64 KiB body caps, and secret-redacted outputs. |

### [`src/self-update/check.js`](../src/self-update/check.js)

| Symbol | Boundary |
| --- | --- |
| `checkSelfUpdate` | Queries npm registry or GitHub Releases (with anonymous fallback and redirect probe) for newer hm versions and caches results locally. |

### [`src/skill-catalog-replacement.js`](../src/skill-catalog-replacement.js)

| Symbol | Boundary |
| --- | --- |
| `fetchCatalogSkill` | Downloads only files named in the shipped skill manifest from a pinned GitHub revision, through the offline-aware network policy. Checks every SHA-256 before installation. |

### [`src/tui/actions/error-inbox.js`](../src/tui/actions/error-inbox.js)

| Symbol | Boundary |
| --- | --- |
| `refreshRecordedErrors` | Refreshes the GitHub status of linked recorded errors through gh (shell: false) and caches it in errors.jsonl; makes no request in offline mode. |
| `uploadRecordedErrors` | Files every new recorded error as a GitHub issue through gh (shell: false) after the user pressed U twice, linking issues that already exist for the fingerprint. |

### [`src/versions.js`](../src/versions.js)

| Symbol | Boundary |
| --- | --- |
| `fetchJson` | Fetches JSON metadata from npm, PyPI, or GitHub APIs via fetchWithNetPolicy with timeout linking and 401 anonymous fallback. |
| `fetchReleaseNotes` | Fetches latest harness release notes from GitHub Releases, raw GitHub CHANGELOG.md, npm, or PyPI and caches sanitized non-error summaries in version-cache.json. |
| `getGithubApiAuthHeaders` | Attaches optional GITHUB_TOKEN/GH_TOKEN bearer auth strictly to https://api.github.com requests unless opted out via HM_NO_GITHUB_AUTH=1 or useGithubToken=false, and refuses all other hosts or credentialed URLs. |
| `resolveGithubLatestReleaseRedirect` | Sends unauthenticated manual-redirect HEAD/GET probes to GitHub releases/latest and parses validated semver tags from the Location header. |

<a id="subprocess"></a>
## `subprocess` - Subprocess Execution

Shell-free child process spawning, process-tree teardown, live streaming commands, and browser/CLI launchers.

### [`src/arch.js`](../src/arch.js)

| Symbol | Boundary |
| --- | --- |
| `getHostArch` | Runs a short host command to detect the true OS architecture under emulation. |

### [`src/atomic-stage.js`](../src/atomic-stage.js)

| Symbol | Boundary |
| --- | --- |
| `linuxStageWithoutProc` | Without Linux procfs, checks an inherited stage descriptor using the current Node executable and a fixed script. |
| `readWindowsSid` | Runs whoami.exe from the kernel-reported System32 directory to read the current Windows account SID. |
| `stagePrefixAsync` | Resolves the Windows account SID asynchronously before staging an async restore. |

### [`src/backup-remote-git.js`](../src/backup-remote-git.js)

| Symbol | Boundary |
| --- | --- |
| `createGitRemoteAdapter` | Syncs per-machine backup branches (hm-backup/<machineId>) via git subprocesses with shell: false and GIT_TERMINAL_PROMPT=0. |

### [`src/backup-remote-rclone.js`](../src/backup-remote-rclone.js)

| Symbol | Boundary |
| --- | --- |
| `createRcloneRemoteAdapter` | Invokes validated absolute rclone binaries with shell: false and strict remote key/target validation. |

### [`src/bug-report.js`](../src/bug-report.js)

| Symbol | Boundary |
| --- | --- |
| `openBugReportInBrowser` | Opens a validated pre-filled GitHub issue URL in the system browser using a checkout-safe launcher. |
| `runCommandAsync` | Spawns the resolved gh executable with shell: false, a scrubbed handoff environment (GitHub tokens dropped unless allowed), a timeout, and an abort signal. |
| `submitBugReportViaGh` | Submits a secret-redacted bug report to GitHub via gh issue create with shell: false and body piped over stdin. |

### [`src/cli/install-verify.js`](../src/cli/install-verify.js)

| Symbol | Boundary |
| --- | --- |
| `probeInstalledVersion` | Runs the newly installed binary with a version flag through captureSubprocess with shell: false. |

### [`src/cli/launch.js`](../src/cli/launch.js)

| Symbol | Boundary |
| --- | --- |
| `runDirectInteractiveSpawn` | Spawns the chosen agent CLI interactively with shell: false and forwards AbortSignal cancellation. |

### [`src/cli/shared/pager.js`](../src/cli/shared/pager.js)

| Symbol | Boundary |
| --- | --- |
| `killWindowsProcessTree` | Runs System32 taskkill.exe with shell: false to terminate a pager process tree on Windows. |
| `writePagedOutput` | Spawns the user pager (PAGER or a default) with shell: false and pipes human-readable output to it. |

### [`src/cli/workspace.js`](../src/cli/workspace.js)

| Symbol | Boundary |
| --- | --- |
| `cmdWorkspace` | Repo-defined layouts need explicit confirmation (prompt or `--yes`) before any pane runs; panes start only through the shell-free mux adapters. |

### [`src/clone/remote.js`](../src/clone/remote.js)

| Symbol | Boundary |
| --- | --- |
| `runGitSafe` | Runs shell-free `git` with `protocol.ext.allow=never`, null hooksPath, and non-interactive terminal guards. |

### [`src/desktop-rex.js`](../src/desktop-rex.js)

| Symbol | Boundary |
| --- | --- |
| `probeSuperlogicalRexBinary` | Runs `rex version` with shell: false from a neutral CWD to verify Superlogical Rex identity and read version without matching Perl (R)?ex. |

### [`src/desktop/index.js`](../src/desktop/index.js)

| Symbol | Boundary |
| --- | --- |
| `launchDesktopApp` | Spawns a detected desktop app detached from the terminal with shell: false. |

### [`src/desktop/plist.js`](../src/desktop/plist.js)

| Symbol | Boundary |
| --- | --- |
| `parseInfoPlist` | Runs the system plist converter with shell: false when a macOS Info.plist cannot be parsed natively. |

### [`src/desktop/probe-linux.js`](../src/desktop/probe-linux.js)

| Symbol | Boundary |
| --- | --- |
| `isLinuxZedEditorBinary` | Runs a candidate zed binary with shell: false to tell the editor apart from the ZFS Event Daemon. |

### [`src/desktop/probe-win.js`](../src/desktop/probe-win.js)

| Symbol | Boundary |
| --- | --- |
| `probeWindowsDesktopMeta` | Runs one batched PowerShell query for MSIX package and executable version metadata. |

### [`src/discover.js`](../src/discover.js)

| Symbol | Boundary |
| --- | --- |
| `readWindowsRegistryPathDirs` | Runs reg.exe query with shell: false to read the Windows registry Path values. |

### [`src/doctor-fix-node.js`](../src/doctor-fix-node.js)

| Symbol | Boundary |
| --- | --- |
| `applyNodeUpgradeFix` | Runs the owning Node.js manager's exact allowlisted upgrade argv (winget, scoop, the keg owner's brew, volta, fnm, or mise) with shell: false after confirmation. |

### [`src/doctor/agy-auth.js`](../src/doctor/agy-auth.js)

| Symbol | Boundary |
| --- | --- |
| `agyKeyringPresence` | Checks Antigravity OAuth entry metadata through a bounded system tool. Discards credential store output after the presence check. |

### [`src/doctor/fix-install-findings.js`](../src/doctor/fix-install-findings.js)

| Symbol | Boundary |
| --- | --- |
| `applyInstallFinding` | Runs the rechecked catalog installer outside the checkout after a #259 settings snapshot. |

### [`src/doctor/fixers/hm-shadowed-execute.js`](../src/doctor/fixers/hm-shadowed-execute.js)

| Symbol | Boundary |
| --- | --- |
| `executeHmShadowedFixLocked` | Deletes shadowed hm install files and directories after confirmation-time safety checks.; Runs package-manager or elevated removal commands with shell: false for shadowed hm installs. |

### [`src/doctor/fixers/install.js`](../src/doctor/fixers/install.js)

| Symbol | Boundary |
| --- | --- |
| `applyInstallFix` | Runs the planned install or repair commands through the injected command runner. |

### [`src/doctor/fixers/lsp.js`](../src/doctor/fixers/lsp.js)

| Symbol | Boundary |
| --- | --- |
| `applyLspBrokenFix` | Repairs a broken LSP: rewrites a configured command after a strict backup, or runs the planned prerequisite and catalog installers, then rescans. |

### [`src/doctor/fixers/npm-allow-scripts.js`](../src/doctor/fixers/npm-allow-scripts.js)

| Symbol | Boundary |
| --- | --- |
| `applyNpmAllowScriptsFix` | Runs the planned npm configuration command to allow install scripts. |

### [`src/doctor/fixers/path-hygiene.js`](../src/doctor/fixers/path-hygiene.js)

| Symbol | Boundary |
| --- | --- |
| `createDefaultWinUserPathAdapter` | Runs PowerShell with shell: false to read or write the Windows user PATH. |
| `readWindowsUserPath` | Runs PowerShell with shell: false to read the Windows user PATH. |

### [`src/doctor/fixers/state-bloat.js`](../src/doctor/fixers/state-bloat.js)

| Symbol | Boundary |
| --- | --- |
| `runGitUpdateRefBatchDelete` | Runs git update-ref --stdin with shell: false and hooks disabled to delete refs in a batch. |

### [`src/doctor/harness-verify.js`](../src/doctor/harness-verify.js)

| Symbol | Boundary |
| --- | --- |
| `probeHarnessAcceptance` | Runs read-only, non-mutating harness CLI acceptance checks (shell: false, neutral CWD, bounded timeout, no workspace binaries, offline-gated) to verify post-fix configs are accepted without schema or parse errors. |

### [`src/doctor/lsp-live-probe.js`](../src/doctor/lsp-live-probe.js)

| Symbol | Boundary |
| --- | --- |
| `probeLspServerLive` | Spawns a wired language server binary with shell: false, neutral CWD, sanitized environment, bounded Content-Length JSON-RPC initialize/shutdown/exit handshake, and guaranteed process-tree teardown. |

### [`src/dotfiles/wsl-transport.js`](../src/dotfiles/wsl-transport.js)

| Symbol | Boundary |
| --- | --- |
| `execWithStdin` | Spawns a command with shell: false, streams input over stdin, and enforces output, timeout, and abort limits. |

### [`src/ecosystem/lsps.js`](../src/ecosystem/lsps.js)

| Symbol | Boundary |
| --- | --- |
| `probeLspBinaryAsync` | Asynchronously runs a detected language server binary with a version flag and a timeout. |
| `probeLspBinarySync` | Runs a detected language server binary with a version flag and a timeout. |

### [`src/fleet/transport.js`](../src/fleet/transport.js)

| Symbol | Boundary |
| --- | --- |
| `openStdioRpcClient` | Spawns shell-free (shell: false) ssh/wsl/docker stdio RPC subprocesses with scrubbed env, SSH ForwardAgent=no/BatchMode=yes, stopped-WSL guard, and OSC-52 response sanitization. |

### [`src/linux-packages.js`](../src/linux-packages.js)

| Symbol | Boundary |
| --- | --- |
| `buildNativeLinuxPackageInstallAction` | Builds the elevated (`sudo -n`) native package-manager install argv from fixed system paths and validated package names only. |

### [`src/local-npm-update.js`](../src/local-npm-update.js)

| Symbol | Boundary |
| --- | --- |
| `runReviewedNpmScripts` | After explicit consent, approves pinned npm scripts in the wrapper directory. For blocked updates, rebuilds those packages and checks the local executable with --version. |

### [`src/mux/detect.js`](../src/mux/detect.js)

| Symbol | Boundary |
| --- | --- |
| `runMuxCommandTail` | Spawns a terminal multiplexer capture command and retains a bounded tail of its stdout. |

### [`src/node-runtime.js`](../src/node-runtime.js)

| Symbol | Boundary |
| --- | --- |
| `probeWingetNodePackage` | Runs read-only `winget list --id OpenJS.NodeJS[.LTS] -e --disable-interactivity` (and on source/agreement errors or timeout, retries with `--source winget`; never accepts agreements) with shell: false, AbortSignal, and a bounded timeout to find the package that owns an MSI Node.js install. |

### [`src/node-win-handoff.js`](../src/node-win-handoff.js)

| Symbol | Boundary |
| --- | --- |
| `queryWindowsNodeLockHolders` | Queries running Windows node.exe processes via trusted PowerShell (shell: false, -NoProfile -NonInteractive, static script) to warn about MSI lock holders before detached handoff. |
| `spawnWindowsNodeHandoff` | Spawns a detached PowerShell helper (shell: false, detached: true, unref) that opens an interactive console, waits for hm to exit and acknowledge the gate file, and runs the exact allowlisted winget.exe Node.js upgrade argv. |

### [`src/platform.js`](../src/platform.js)

| Symbol | Boundary |
| --- | --- |
| `copyToClipboard` | Pipes text to a platform clipboard command with shell: false. |
| `copyToClipboardAsync` | Asynchronously pipes text to a platform clipboard command with a per-candidate timeout. |
| `openExternalTarget` | Spawns the platform file manager or browser to open a URL, file, or folder. |

### [`src/probe-security.js`](../src/probe-security.js)

| Symbol | Boundary |
| --- | --- |
| `getPrivateProbeCwd` | Enforces a non-world-writable working directory for read-only subprocess probes, using a per-process mode-`0700` empty directory (cleaned on exit) or validated explicit parent directory without touching `hm` cache dirs. |

### [`src/probes/auth.js`](../src/probes/auth.js)

| Symbol | Boundary |
| --- | --- |
| `probeTier1AuthHealth` | Probes Tier-1 harness CLI auth health via read-only subprocesses and inspects JWT expiry metadata without exposing token values. |

### [`src/probes/mcp-stdio.js`](../src/probes/mcp-stdio.js)

| Symbol | Boundary |
| --- | --- |
| `probeStdioMcpServer` | Spawns opt-in local stdio MCP servers with sanitized child environment, shell: false, bounded JSON-RPC framing, and workspace trust checks. |

### [`src/processes.js`](../src/processes.js)

| Symbol | Boundary |
| --- | --- |
| `scanRunningProcesses` | Reads local running process tables (Windows tasklist, Linux /proc, macOS ps) read-only to detect active AI harnesses and desktop apps. |

### [`src/project-audit/gitignore.js`](../src/project-audit/gitignore.js)

| Symbol | Boundary |
| --- | --- |
| `checkGitignoreLeaksAsync` | Runs git, resolved outside the audited repository, with shell: false to list tracked and ignored local agent files. |
| `checkGitignoreLeaksSync` | Runs git, resolved outside the audited repository, with shell: false to list tracked and ignored local agent files. |

### [`src/publish-no-replace.js`](../src/publish-no-replace.js)

| Symbol | Boundary |
| --- | --- |
| `linkOrMoveNoReplaceAsync` | Uses an asynchronous native no-replace move when the volume cannot publish a hard link. |
| `publishNoReplace` | Uses a bounded system helper and a native no-replace move to publish a complete sibling or child-staged temp on filesystems without hard links. |

### [`src/registry.js`](../src/registry.js)

| Symbol | Boundary |
| --- | --- |
| `validateInstallAction` | Validates remote registry install actions against an allowlisted package-manager grammar (npm, uv, cargo, winget, rustup, go, brew, flatpak) and derives deterministic labels. |

### [`src/remote/ansi-render.js`](../src/remote/ansi-render.js)

| Symbol | Boundary |
| --- | --- |
| `renderAnsiToPng` | Launches a locally installed Edge/Chromium without a shell, on a private temporary profile, to rasterize an already home-path-redacted screen capture. |

### [`src/remote/compare-wsl.js`](../src/remote/compare-wsl.js)

| Symbol | Boundary |
| --- | --- |
| `collectWslInventorySnapshot` | Collects a read-only, strictly redacted WSL distro inventory via wsl.exe with shell: false and --noprofile --norc, never reading protected auth files. |

### [`src/remote/headless.js`](../src/remote/headless.js)

| Symbol | Boundary |
| --- | --- |
| `spawnHeadlessRemoteProcess` | Spawns a detached headless hm remote TUI child process with shell: false and waits for its private session descriptor. |

### [`src/remote/sandbox.js`](../src/remote/sandbox.js)

| Symbol | Boundary |
| --- | --- |
| `runSandboxForeground` | Re-runs hm with shell: false and a sandbox-only environment, forwarding termination signals. |

### [`src/repro/provision-apply.js`](../src/repro/provision-apply.js)

| Symbol | Boundary |
| --- | --- |
| `executeReproProvision` | Guarded repro provisioning runner enforcing --i-understand-this-modifies-host, same-OS policy, strict allowlisted shell: false argv, pre-backup no-clobber configs, and post-provision SBOM fidelity diff. |

### [`src/repro/provision-validate.js`](../src/repro/provision-validate.js)

| Symbol | Boundary |
| --- | --- |
| `validateAllowlistedArgv` | Enforces strict executable and argv allowlist invariants before script emission or shell-free provisioning execution. |
| `validateProvisionPurl` | Validates every PURL ecosystem, package ID, scope, and version against strict per-ecosystem allowlist regexes before command generation. |

### [`src/repro/sandbox.js`](../src/repro/sandbox.js)

| Symbol | Boundary |
| --- | --- |
| `prepareReproSandbox` | Builds an isolated repro sandbox confined via HM_SANDBOX_ROOT and HM_SANDBOX_PROBES=1 with strict symlink/traversal containment checks and owner-verified cleanup. |
| `runReproSandboxExec` | Runs read-only child hm commands inside the repro sandbox using execPath with shell: false, output byte cap, and process-tree teardown. |
| `runReproSandboxShell` | Launches an interactive shell inside the isolated repro sandbox with shell: false, a [hm-repro] prompt, and signal-safe temp directory cleanup. |

### [`src/scanner/exec.js`](../src/scanner/exec.js)

| Symbol | Boundary |
| --- | --- |
| `execCapture` | Runs a short probe command through captureSubprocess with a timeout and process-tree teardown. |

### [`src/self-update/apply-npm.js`](../src/self-update/apply-npm.js)

| Symbol | Boundary |
| --- | --- |
| `runNpmSelfUpdate` | Runs verified global npm self-update with sanitized PATH, atomic EEXIST collision staging/rollback, and post-update verification. |

### [`src/self-update/apply.js`](../src/self-update/apply.js)

| Symbol | Boundary |
| --- | --- |
| `runSelfUpdate` | Updates hm in place for verified git checkouts, release-installer archives, or global npm installs while refusing dirty trees, downgrades, and unmanaged directories. |

### [`src/self-update/subprocess-env.js`](../src/self-update/subprocess-env.js)

| Symbol | Boundary |
| --- | --- |
| `runDetachedPosixStreamingCommand` | Spawns detached POSIX self-update installer or package-manager commands with shell: false and sanitized environment. |

### [`src/sessions.js`](../src/sessions.js)

| Symbol | Boundary |
| --- | --- |
| `openSessionInTerminal` | Spawns a terminal emulator with shell: false to resume a session in a new window or tab. |

### [`src/subprocess.js`](../src/subprocess.js)

| Symbol | Boundary |
| --- | --- |
| `captureSubprocess` | Spawns asynchronous child processes with shell: false, explicit argv, bounded stdout/stderr buffers, timeout/AbortSignal teardown, and signal-aware exit normalization. |
| `captureSubprocessSync` | Spawns synchronous child processes with shell: false, explicit argv, bounded maxBuffer, timeout, and signal-aware exit normalization. |
| `killSurvivingProcessGroup` | Sends SIGKILL to the surviving members of a detached POSIX process group. |
| `terminateChildProcess` | Terminates spawned child process trees using detached POSIX process-group SIGKILL or Windows taskkill /PID /T /F without PID-reuse hazards. |

### [`src/tui/handoff.js`](../src/tui/handoff.js)

| Symbol | Boundary |
| --- | --- |
| `capturePosixTermios` | Runs stty with shell: false to capture terminal settings. |
| `isPosixForegroundTty` | Runs ps with shell: false to check foreground terminal ownership. |
| `readPosixProcessTable` | Reads the process table, running ps with shell: false when needed. |
| `restorePosixTermios` | Runs stty with shell: false to restore terminal settings. |
| `startInteractiveHandoff` | Spawns and supervises an interactive troubleshooting agent with shell: false.; Creates and removes a temporary status file for the supervised handoff. |

### [`src/tui/keypress/run-modal.js`](../src/tui/keypress/run-modal.js)

| Symbol | Boundary |
| --- | --- |
| `handleRunModalKeypress` | Relaunches hm with the current Node executable and arguments, shell: false. |

### [`src/uninstall.js`](../src/uninstall.js)

| Symbol | Boundary |
| --- | --- |
| `applyUninstall` | Runs the owning package manager's uninstall command (npm uninstall -g, uv tool uninstall, cargo uninstall, rustup component remove, brew uninstall [--cask], winget uninstall, scoop uninstall, flatpak uninstall --user) resolved outside the current checkout with shell: false, after the harness config and skill removals or harness config backup that follow one pre-mutation backup. |

### [`src/updater/actions.js`](../src/updater/actions.js)

| Symbol | Boundary |
| --- | --- |
| `installDiscoverHarness` | Executes an allowlisted Discover catalog install command via runStreamingCommand (refused when offline mode is active). |
| `removeInstallAction` | Uninstalls duplicate npm or standalone harness installations and cleans associated user PATH entries. |
| `updateHostHarness` | Runs the configured host update unless offline. Checks local npm updates with the installed executable's --version command. |
| `updateWslHarness` | Executes a harness update inside a specified WSL distribution via wsl.exe with bash pipefail wrapping (refused when offline mode is active). |

### [`src/updater/npm-scripts-approve.js`](../src/updater/npm-scripts-approve.js)

| Symbol | Boundary |
| --- | --- |
| `approveAndRebuildNpmScripts` | Approves version-pinned npm 11.20+ install scripts in a verified local prefix with shell: false and atomic package.json policy rollback on mismatch or failure. |

### [`src/updater/process.js`](../src/updater/process.js)

| Symbol | Boundary |
| --- | --- |
| `killProcessTree` | Terminates active streaming child processes and their process trees cleanly via taskkill /T /F on Windows or process-group signals on POSIX. |

### [`src/updater/runner.js`](../src/updater/runner.js)

| Symbol | Boundary |
| --- | --- |
| `resolveNpmGlobalPrefix` | Runs `npm prefix -g` (read-only) through the same command resolution as the removal it checks. |
| `runStreamingCommand` | Executes package-manager, repair, or update commands with shell: false, Windows CWD-shadow protection, bash pipefail enforcement, and live streaming output. |

### [`src/utilities/detect.js`](../src/utilities/detect.js)

| Symbol | Boundary |
| --- | --- |
| `scanInstalledUtilities` | Discovers installed catalog utilities and executes read-only version probes with shell: false outside excluded project checkouts. |
| `scanInstalledUtilitiesAsync` | Concurrently executes read-only utility version probes via spawn with shell: false, bounded concurrency, checkout exclusions, and AbortSignal teardown. |

### [`src/utilities/os-owners.js`](../src/utilities/os-owners.js)

| Symbol | Boundary |
| --- | --- |
| `createOsPackageOwnerResolver` | Executes read-only OS package ownership queries (dpkg -S, rpm -qf, pacman -Qoq, apk info --who-owns, port provides). |

### [`src/utilities/probe.js`](../src/utilities/probe.js)

| Symbol | Boundary |
| --- | --- |
| `probeUtilityVersion` | Runs read-only utility version probes (`--version` / `go version`) with shell: false, offline-safe env, and bounded timeout/buffer. |
| `probeUtilityVersionAsync` | Runs async read-only utility version probes (`--version` / `go version`) with shell: false, offline-safe env, AbortSignal, and bounded timeout/buffer. |

### [`src/windows-file-operation.js`](../src/windows-file-operation.js)

| Symbol | Boundary |
| --- | --- |
| `runWindowsFileOperation` | Runs a fixed file operation with system PowerShell in its install directory. File names travel as environment data. |

### [`src/winget-owner.js`](../src/winget-owner.js)

| Symbol | Boundary |
| --- | --- |
| `createWingetUtilityOwnerResolver` | Runs read-only `winget list --id <wingetId> -e --disable-interactivity` (and on source/agreement errors, retries with `--source winget`; never accepts agreements) with shell: false and a bounded timeout to detect WinGet-managed MSI utility installs. |
| `probeWingetUtilityPackageAsync` | Asynchronously runs read-only `winget list --id <wingetId> -e --disable-interactivity` (and on source/agreement errors or timeout, retries with `--source winget`; never accepts agreements) with shell: false, AbortSignal, and a bounded timeout to detect WinGet-managed MSI utility installs. |

### [`src/wsl.js`](../src/wsl.js)

| Symbol | Boundary |
| --- | --- |
| `scanWslDistro` | Executes the batched read-only bash probe inside a specified WSL distribution via wsl.exe and caches complete inventory results. |
| `shutdownWsl` | Shuts down all running WSL2 distributions and the WSL2 lightweight VM via wsl.exe --shutdown. |
| `terminateWslDistro` | Terminates a single running WSL distribution via wsl.exe --terminate. |

<a id="secret-redaction"></a>
## `secret-redaction` - Secret Redaction

Single-pass scrubbing of credentials, PEM private keys, JWTs, URLs, auth headers, and config diff secrets.

### [`src/activity-log.js`](../src/activity-log.js)

| Symbol | Boundary |
| --- | --- |
| `redactActivityText` | Redacts secrets, bearer tokens, API keys, URL credentials, environment assignments, and credential-file paths from every activity-log field before it is persisted or displayed. |
| `sanitizeActivityEntry` | Allow-lists the activity-log schema and redacts summary, targets, error, command, and Doctor fix ledger fields (ruleId, ruleVersion, fixAction, targetPath, backupId, manualRollbackOnly, restoreScope, valueKind, beforeSha256, afterSha256, hmVersion, verificationStatus, verificationDetail) so no unvetted key or raw secret is written to or rendered from activity.jsonl. |

### [`src/backup-crypto.js`](../src/backup-crypto.js)

| Symbol | Boundary |
| --- | --- |
| `redactAndVerifyPlaintextEntry` | Enforces strict dotfile redaction plus fail-closed detectPlaintextSecrets and scanForSurvivingSecrets checks before plaintext Git push. |

### [`src/backup-policy.js`](../src/backup-policy.js)

| Symbol | Boundary |
| --- | --- |
| `isProtectedBackupAuthPath` | Identifies protected credential, auth, and private key paths excluded from backup snapshots, dotfiles, and restores. |

### [`src/clone/bundle.js`](../src/clone/bundle.js)

| Symbol | Boundary |
| --- | --- |
| `assertRedactedPayloadClean` | Fails closed if any unredacted credential, private key, JWT, or home path survives inside a redacted setup bundle. |
| `encodeSetupBundle` | Serializes and optionally encrypts (AES-256-GCM + scrypt) a Gold Setup bundle; unencrypted output is allowed only for verified --redacted bundles. |

### [`src/clone/export-helpers.js`](../src/clone/export-helpers.js)

| Symbol | Boundary |
| --- | --- |
| `prepareExportFileContent` | Redacts secrets and home paths from exported setup files, failing closed on unredactable binary or oversized inputs. |

### [`src/clone/export.js`](../src/clone/export.js)

| Symbol | Boundary |
| --- | --- |
| `captureSetupSnapshot` | Captures installed tool inventories and logical-root-mapped configs while strictly excluding protected auth/credential paths and masking secrets when --redacted. |

### [`src/doctor-bundle-redact.js`](../src/doctor-bundle-redact.js)

| Symbol | Boundary |
| --- | --- |
| `redactEnterpriseText` | Strips secrets, tokens, env values, usernames, hostnames, home and workspace paths, corporate repo/org URLs and names, and email addresses before any offline diagnostic bundle is written. |
| `verifyBundleRedaction` | Audits serialized offline diagnostic bundles before disk write and fails closed if any secret, username, hostname, home/workspace path, work repository name, or email remains. |

### [`src/doctor-bundle.js`](../src/doctor-bundle.js)

| Symbol | Boundary |
| --- | --- |
| `readAndParseDoctorBundle` | Reads offline diagnostic bundles through a single bounded O_NOFOLLOW descriptor, validates the bundle schema, and re-sanitizes all imported findings and error journal entries. |

### [`src/error-journal.js`](../src/error-journal.js)

| Symbol | Boundary |
| --- | --- |
| `redactErrorText` | Redacts tokens, env values, credential-file paths, home paths, the OS user name, and the host name from error text before it is written to errors.jsonl or sent in a GitHub issue. |
| `sanitizeErrorEntry` | Allow-lists the error-journal schema and re-redacts every text field on read and write so no unvetted key or raw value is stored in or rendered from errors.jsonl. |

### [`src/error-upload.js`](../src/error-upload.js)

| Symbol | Boundary |
| --- | --- |
| `buildErrorIssueDraft` | Builds GitHub issue text only from already-redacted error-journal fields, re-redacting each field and neutralizing @-mentions and code fences. |

### [`src/inventory-cache.js`](../src/inventory-cache.js)

| Symbol | Boundary |
| --- | --- |
| `sanitizeInventoryForCache` | Projects inventory rows onto a fixed allowlist of primitive display fields, dropping command specs, env vars, nested config objects, and secret-looking strings before anything is persisted. |

### [`src/leak-audit.js`](../src/leak-audit.js)

| Symbol | Boundary |
| --- | --- |
| `auditRedactedItems` | Runs an opt-in advisory Jev second-pass PII and secret-leak audit strictly after deterministic redaction; skips cleanly with zero network calls when TYPESAFE_API_KEY is absent or offline mode is active. |
| `extractAuditCandidateLines` | Extracts bounded, terminal-sanitized candidate lines from already-redacted outputs while detecting and masking the caller's API key after escape stripping and before truncation. |

### [`src/net.js`](../src/net.js)

| Symbol | Boundary |
| --- | --- |
| `redactProxyUrl` | Strips embedded username/password credentials from proxy URLs fail-closed before logging or error reporting. |

### [`src/redaction.js`](../src/redaction.js)

| Symbol | Boundary |
| --- | --- |
| `redactCliArgCredentials` | Redacts credential values that follow secret-bearing CLI flags without touching already-redacted or placeholder values. |
| `redactClippedHomePaths` | Screen captures only; matches fragments of the current home directory next to a clip edge. |
| `redactJsonSecretValues` | Redacts JSON secret field values (strings, scalars, arrays, objects) in linear time without regex backtracking. |
| `redactPemBlocks` | Redacts PEM and OpenPGP private key blocks fail-closed, including truncated streams missing a BEGIN marker. |
| `redactSecretsText` | Applies single-pass secret redaction to arbitrary diagnostic or log text before display or export. |
| `redactSensitiveOutput` | Runs the full single-pass redaction pipeline stripping ANSI/control chars, home paths, PEM keys, JSON/YAML secrets, URLs, API tokens, auth headers, CLI flags, and JWTs. |
| `redactStandaloneJwts` | Redacts standalone three-part base64url JWT tokens in linear time. |
| `redactUrlMatch` | Redacts URL userinfo credentials, non-diagnostic query parameters, webhook capability paths, and non-anchor URL fragments. |
| `redactYamlSecretBlocks` | Redacts YAML secret key lines and indented multiline continuation blocks fail-closed. |

### [`src/remote/compare-bridge.js`](../src/remote/compare-bridge.js)

| Symbol | Boundary |
| --- | --- |
| `buildGoldSetupManifest` | Builds a strictly redacted, OS-neutral Gold Setup bridge manifest from selected compared items with zero auth files or raw secrets. |

### [`src/remote/compare-wsl.js`](../src/remote/compare-wsl.js)

| Symbol | Boundary |
| --- | --- |
| `buildWslCompareProbeScript` | Probes only allowlisted non-auth dotfiles, global rules, skills, utilities, and shell profiles inside a WSL distro using bounded reads and base64 framing. |

### [`src/remote/compare.js`](../src/remote/compare.js)

| Symbol | Boundary |
| --- | --- |
| `compareInventories` | Compares two strictly redacted host inventory snapshots across tools, skills, MCPs, statuslines, global rules, configs, and shell profiles, emitting only redacted unified diffs and excluding protected auth paths. |

### [`src/remote/data-rpc.js`](../src/remote/data-rpc.js)

| Symbol | Boundary |
| --- | --- |
| `collectLocalInventorySnapshot` | Collects a read-only, strictly redacted local inventory snapshot (tools, skills, MCPs, statuslines, global rules, non-auth configs, shell profiles) with zero auth-file reads and deep secret scrubbing. |
| `handleRemoteDataRpc` | Serves typed read-only data RPCs over authenticated hm remote sessions using deeply-redacted source-host projections. |

### [`src/remote/recorder.js`](../src/remote/recorder.js)

| Symbol | Boundary |
| --- | --- |
| `redactRecordedPayload` | Redacts remote input on ingest: typed/pasted text is dropped, keys entered into text fields are masked, and action values are secret- and home-path-redacted. |

### [`src/repro/bug-report-repro.js`](../src/repro/bug-report-repro.js)

| Symbol | Boundary |
| --- | --- |
| `inspectSingleFileReproForBugReport` | Validates a single-file repro bundle read-only (integrity + clean secret scan) before referencing its redacted summary in a bug report. |

### [`src/repro/capture.js`](../src/repro/capture.js)

| Symbol | Boundary |
| --- | --- |
| `captureReproBundle` | Captures a redacted, anonymized repro bundle statelessly and aborts fail-closed with zero written files if any secret pattern survives. |

### [`src/repro/cyclonedx.js`](../src/repro/cyclonedx.js)

| Symbol | Boundary |
| --- | --- |
| `buildCycloneDxSbom` | Generates an anonymized CycloneDX 1.6 SBOM JSON document from local inventory without emitting secrets, usernames, or hostnames. |

### [`src/repro/redact.js`](../src/repro/redact.js)

| Symbol | Boundary |
| --- | --- |
| `anonymizeReproText` | Applies structural path/identity anonymization followed by the full src/redaction.js secret redaction pipeline. |
| `createReproAnonymizer` | Builds structural path and identity anonymization rules for SBOMs and repro bundles without exposing raw host usernames, hostnames, or user profile paths. |
| `scanForSurvivingSecrets` | Fail-closed verification pass that blocks writing any SBOM or repro bundle if any src/redaction.js rule or identity check detects surviving sensitive data. |

### [`src/structured-redaction.js`](../src/structured-redaction.js)

| Symbol | Boundary |
| --- | --- |
| `maskStructuredSecrets` | Masks env, header and secret-key values in JSON/JSONC/TOML/YAML config text by structure. |
| `redactStructuredConfigText` | Returns config text safe to render: structural env/header masking plus regex secret redaction. |

### [`src/troubleshoot-context.js`](../src/troubleshoot-context.js)

| Symbol | Boundary |
| --- | --- |
| `sanitizeSessionText` | Redacts credentials, tokens, and home paths from troubleshooting session context, outbox payloads, and field-fix records before disk write or display. |

### [`src/untrusted-text.js`](../src/untrusted-text.js)

| Symbol | Boundary |
| --- | --- |
| `sanitizeUntrustedMetadataText` | Sanitizes untrusted SKILL.md and MCP metadata by stripping bidi/tag stealth characters and neutralizing indirect prompt-injection delimiters and override directives. |
| `stripBidiAndStealthChars` | Strips Trojan Source Unicode bidi controls and Unicode Tag smuggling sequences from untrusted text. |

### [`src/url-redaction.js`](../src/url-redaction.js)

| Symbol | Boundary |
| --- | --- |
| `redactHttpUrlsInText` | Redacts credentials, query parameters, and fragments from embedded HTTP(S) URLs in text. |
| `redactUrlOriginPath` | Strips URL credentials, query strings, and fragments before logging or displaying URLs. |

### [`src/versions.js`](../src/versions.js)

| Symbol | Boundary |
| --- | --- |
| `getGithubApiAuthHeaders` | Attaches optional GITHUB_TOKEN/GH_TOKEN bearer auth strictly to https://api.github.com requests unless opted out via HM_NO_GITHUB_AUTH=1 or useGithubToken=false, and refuses all other hosts or credentialed URLs. |

<a id="backup-store"></a>
## `backup-store` - Backup Store

Content-addressable config snapshots, auth-file exclusions, atomic restores, deletion, and local exports.

### [`src/advisor-harnesses.js`](../src/advisor-harnesses.js)

| Symbol | Boundary |
| --- | --- |
| `applyHarnessRecommendations` | Creates a restorable backup snapshot via createBackupSnapshot() before atomically writing supported third-party harness configs with writeFileAtomic() (0600, fail-closed on backup failure unless --force / allowWithoutBackup is explicitly set). |

### [`src/auto-backup.js`](../src/auto-backup.js)

| Symbol | Boundary |
| --- | --- |
| `runAutoBackup` | Takes change-detected background snapshots without blocking, writing nothing when watched files are unchanged. |

### [`src/backup-created-file.js`](../src/backup-created-file.js)

| Symbol | Boundary |
| --- | --- |
| `undoCreation` | Checks the generated file or dotfile link against its creation receipt before removing it during backup restore. |

### [`src/backup-crypto.js`](../src/backup-crypto.js)

| Symbol | Boundary |
| --- | --- |
| `deriveMasterKeyFromPassphrase` | Derives a 256-bit backup master key from a user passphrase with scrypt without persisting the passphrase. |
| `encryptEnvelope` | Encrypts backup blobs and manifests with HKDF per-object subkeys and AES-256-GCM authenticated against object context AAD. |
| `writeKeyfileAtomic` | Persists 32-byte backup encryption keyfiles atomically with 0600 permissions outside synced remote folders. |

### [`src/backup-exact-restore.js`](../src/backup-exact-restore.js)

| Symbol | Boundary |
| --- | --- |
| `commitExactRestoreRemovals` | Atomically claims and unlinks post-snapshot files inside recorded captured directory groups only during opt-in `--exact` restore after verifying pre-restore SHA-256 parity. |
| `commitExactRestoreRemovalsAsync` | Yields and checks AbortSignal between atomic claim-and-unlink removals during async `--exact` restore. |

### [`src/backup-export-audit.js`](../src/backup-export-audit.js)

| Symbol | Boundary |
| --- | --- |
| `collectRedactedBackupAuditItems` | Reads snapshot blobs strictly read-only (lockless, without migrating legacy stores), runs deterministic export redaction, and retains only bounded candidate lines with opaque file IDs in memory without modifying the store or destination directory. |

### [`src/backup-export-helpers.js`](../src/backup-export-helpers.js)

| Symbol | Boundary |
| --- | --- |
| `exportBackupSnapshotUnlockedAsync` | Exports snapshot blobs asynchronously into a validated local directory, checking symlink escapes and optional redaction before atomic 0600 writes. |

### [`src/backup-export-stage.js`](../src/backup-export-stage.js)

| Symbol | Boundary |
| --- | --- |
| `prepareAuditedExportStaging` | Validates an audited export destination and parent owner/ACL trust chain under an external sibling lock and creates an isolated 0700/ACL-restricted sibling staging directory on the same filesystem. |

### [`src/backup-manifest-v2.js`](../src/backup-manifest-v2.js)

| Symbol | Boundary |
| --- | --- |
| `getOrCreateBackupMachineId` | Persists an independent random backup machineId (0600) in the local backup store without reading host hardware or telemetry IDs. |

### [`src/backup-ops.js`](../src/backup-ops.js)

| Symbol | Boundary |
| --- | --- |
| `deleteSnapshotUnlocked` | Resolves snapshot refs, refuses symlinks and non-regular files via lstat before unlink, and garbage-collects unreferenced blobs when manifests are healthy. |
| `deleteSnapshotUnlockedAsync` | Resolves snapshot refs asynchronously, refuses symlinks and non-regular files via lstat before unlink, and garbage-collects unreferenced blobs when manifests are healthy. |
| `pinSnapshotUnlocked` | Resolves snapshot refs under the store lock, checks manifest byte caps, and updates pinned metadata atomically with 0600 permissions. |
| `pinSnapshotUnlockedAsync` | Resolves snapshot refs asynchronously under the store lock, checks manifest byte caps, and updates pinned metadata atomically with 0600 permissions. |

### [`src/backup-policy.js`](../src/backup-policy.js)

| Symbol | Boundary |
| --- | --- |
| `isProtectedBackupAuthPath` | Identifies protected credential, auth, and private key paths excluded from backup snapshots, dotfiles, and restores. |

### [`src/backup-rebase.js`](../src/backup-rebase.js)

| Symbol | Boundary |
| --- | --- |
| `restoreRebasedSnapshot` | Re-maps Manifest v2 logical paths to target host roots, checks OS compatibility and path boundaries, and writes restored files atomically. |

### [`src/backup-remote-auth.js`](../src/backup-remote-auth.js)

| Symbol | Boundary |
| --- | --- |
| `ensureVerifiedPulledBlob` | Persists active remote metadata fingerprints and downloads, verifies, and caches pulled remote blobs with 0600 atomic writes. |

### [`src/backup-remote-dir.js`](../src/backup-remote-dir.js)

| Symbol | Boundary |
| --- | --- |
| `createDirRemoteAdapter` | Reads and writes offsite backup objects in a validated non-symlink directory with 0600 atomic writes and symlink-escape checks. |

### [`src/backup-remote-gc.js`](../src/backup-remote-gc.js)

| Symbol | Boundary |
| --- | --- |
| `gcBackupRemote` | Marks referenced blobs across all machine manifests and sweeps unreferenced blobs only after the configured grace window expires. |

### [`src/backup-remote-git.js`](../src/backup-remote-git.js)

| Symbol | Boundary |
| --- | --- |
| `createGitRemoteAdapter` | Syncs per-machine backup branches (hm-backup/<machineId>) via git subprocesses with shell: false and GIT_TERMINAL_PROMPT=0. |

### [`src/backup-remote-rclone.js`](../src/backup-remote-rclone.js)

| Symbol | Boundary |
| --- | --- |
| `createRcloneRemoteAdapter` | Invokes validated absolute rclone binaries with shell: false and strict remote key/target validation. |

### [`src/backup-remote-sync.js`](../src/backup-remote-sync.js)

| Symbol | Boundary |
| --- | --- |
| `pullBackupRemote` | Downloads, decrypts, and SHA-256-verifies offsite snapshots and blobs into the local pulled remote cache. |
| `pushBackupRemote` | Encrypts local blobs and manifests (or fails closed through plaintext redaction) before pushing to offsite remotes. |

### [`src/backup-remote.js`](../src/backup-remote.js)

| Symbol | Boundary |
| --- | --- |
| `saveRemotesRegistry` | Persists configured offsite remote definitions atomically with 0600 permissions without storing passphrases or raw key bytes. |

### [`src/backup-restore-worker.js`](../src/backup-restore-worker.js)

| Symbol | Boundary |
| --- | --- |
| `runRestoreWorker` | Starts the packaged restore worker with shell disabled and a restricted environment. Snapshot contents travel through stdin. |

### [`src/backup-sidecars.js`](../src/backup-sidecars.js)

| Symbol | Boundary |
| --- | --- |
| `gcOrphanedSkillSyncManifests` | Scans backup store skill-sync sidecars with O_NOFOLLOW\|O_NONBLOCK and unlinks only regular non-symlink sidecars whose backupId is no longer retained. |
| `gcOrphanedSkillSyncManifestsAsync` | Asynchronously scans backup store skill-sync sidecars with O_NOFOLLOW\|O_NONBLOCK and unlinks only regular non-symlink sidecars whose backupId is no longer retained. |
| `publishDotfilesCreationsUnlocked` | Finalizes pending dotfiles-link creation receipts under the backup store lock and atomically rewrites the snapshot manifest with 0600 permissions. |

### [`src/backup-verify.js`](../src/backup-verify.js)

| Symbol | Boundary |
| --- | --- |
| `verifyBackupStore` | Reads the backup store under its lock. Repair only renames unreadable snapshot manifests into a 0700 quarantine directory inside the store; it never follows links and never deletes data. |

### [`src/backup/blobs.js`](../src/backup/blobs.js)

| Symbol | Boundary |
| --- | --- |
| `writeFileAtomicSecure` | Writes backup blobs and manifests atomically using exclusive temp files and owner-only permissions. |

### [`src/backup/export.js`](../src/backup/export.js)

| Symbol | Boundary |
| --- | --- |
| `exportBackupSnapshot` | Exports snapshot contents to a validated local directory while rejecting UNC/root/home/symlink-escape destinations. |
| `importBackupSnapshot` | Reads a local export directory without following symlinks, verifies every file hash, and writes blobs and one manifest into the backup store under its lock. |

### [`src/backup/queries.js`](../src/backup/queries.js)

| Symbol | Boundary |
| --- | --- |
| `deleteBackupSnapshot` | Validates snapshot IDs, rejects symlink targets, deletes snapshot metadata under store lock, and garbage-collects unreferenced blobs. |

### [`src/backup/restore.js`](../src/backup/restore.js)

| Symbol | Boundary |
| --- | --- |
| `restoreBackupSnapshot` | Restores files atomically after a safety snapshot. Replaces destination links and junctions before writing and excludes protected auth paths. |

### [`src/backup/retention.js`](../src/backup/retention.js)

| Symbol | Boundary |
| --- | --- |
| `pruneBackupStore` | Deletes expired snapshot manifests and unreferenced content-addressed blobs under the backup store lock. |

### [`src/backup/snapshot-helpers.js`](../src/backup/snapshot-helpers.js)

| Symbol | Boundary |
| --- | --- |
| `cleanupStagedBlobs` | Removes newly staged non-symlink blob files when a snapshot capture is aborted before manifest publish. |

### [`src/backup/snapshot.js`](../src/backup/snapshot.js)

| Symbol | Boundary |
| --- | --- |
| `createBackupSnapshot` | Captures an atomic content-addressable snapshot of eligible local configs under a store lock while excluding protected auth/credential files. |

### [`src/backup/store.js`](../src/backup/store.js)

| Symbol | Boundary |
| --- | --- |
| `withBackupStoreLock` | Validates backup store directories without following symlinks and coordinates exclusive interprocess `.store.lock` files. |

### [`src/checked-removal.js`](../src/checked-removal.js)

| Symbol | Boundary |
| --- | --- |
| `removeCheckedArtifacts` | Deletes leftover artifacts only when each still matches the identity recorded before its backup. |
| `removeListedTree` | Deletes only the listed, identity-checked entries with unlink and non-recursive rmdir; never follows a link. |

### [`src/cli/backup-auto.js`](../src/cli/backup-auto.js)

| Symbol | Boundary |
| --- | --- |
| `spawnDetachedAutoBackup` | Spawns detached `hm backup auto --quiet` with shell: false, stdio: ignore, and HM_NO_AUTO_BACKUP=1 when foreground auto-backup discovery exceeds the CLI exit budget. |

### [`src/cli/backup.js`](../src/cli/backup.js)

| Symbol | Boundary |
| --- | --- |
| `cmdBackup` | Dispatches CLI backup create, list, show, diff, restore, rollback, pin, unpin, delete, prune, verify, export, and import operations with confirmation and dry-run guards. |

### [`src/clone/apply.js`](../src/clone/apply.js)

| Symbol | Boundary |
| --- | --- |
| `applyClonePlan` | Executes staged setup clone after taking a mandatory #259 pre-clone CAS backup and running post-clone hm doctor verification. |

### [`src/clone/bundle.js`](../src/clone/bundle.js)

| Symbol | Boundary |
| --- | --- |
| `decodeSetupBundle` | Parses and decrypts (AES-256-GCM) a Gold Setup bundle with bounded decompression and SHA-256 verification. |
| `encodeSetupBundle` | Serializes and optionally encrypts (AES-256-GCM + scrypt) a Gold Setup bundle; unencrypted output is allowed only for verified --redacted bundles. |

### [`src/clone/export.js`](../src/clone/export.js)

| Symbol | Boundary |
| --- | --- |
| `captureSetupSnapshot` | Captures installed tool inventories and logical-root-mapped configs while strictly excluding protected auth/credential paths and masking secrets when --redacted. |

### [`src/clone/remote.js`](../src/clone/remote.js)

| Symbol | Boundary |
| --- | --- |
| `fetchBundleFromGitRemote` | Clones a validated Git setup remote into an isolated 0700 temp directory and reads the requested profile bundle without following symlinks. |
| `pushBundleToGitRemote` | Clones, commits, and pushes an encoded setup bundle to a validated Git setup remote without shell interpolation. |

### [`src/config-backup.js`](../src/config-backup.js)

| Symbol | Boundary |
| --- | --- |
| `backupConfigBeforeSave` | Reads hm's config file to hash it and snapshots it into the local backup store; never writes the config. |

### [`src/doctor-batch.js`](../src/doctor-batch.js)

| Symbol | Boundary |
| --- | --- |
| `createSingleBackupDoctorBatch` | Creates one consolidated pre-mutation backup snapshot covering every file target of a grouped Doctor fix batch before any fix mutates disk, aborting fail-closed if the backup fails. |

### [`src/doctor/dangling-links.js`](../src/doctor/dangling-links.js)

| Symbol | Boundary |
| --- | --- |
| `createCheckedInstructionLink` | Recreates a verified link by basename in a child process whose working directory matches the checked parent. |

### [`src/remote/compare-bridge.js`](../src/remote/compare-bridge.js)

| Symbol | Boundary |
| --- | --- |
| `applyCompareSelection` | Applies only explicitly allowlisted non-auth compared rules/configs atomically with mode 0600 after taking a #259 pre-mutation backup, refusing untrusted peer paths, auth files, symlink escapes, and placeholder overwrites without --force. |

### [`src/repro/backup-sbom.js`](../src/repro/backup-sbom.js)

| Symbol | Boundary |
| --- | --- |
| `attachSbomToBackupSnapshot` | Attaches a verified, secret-redacted CycloneDX bom.cdx.json sidecar (0600) to backup snapshots without modifying snapshot config entries. |

### [`src/repro/inspect.js`](../src/repro/inspect.js)

| Symbol | Boundary |
| --- | --- |
| `inspectReproBundle` | Strictly read-only repro bundle validator verifying integrity.json SHA-256 hashes on single-read buffers, schema versions, memory bounds, and symlink/UNC/path-traversal safety. |

<a id="config-writes"></a>
## `config-writes` - Config & File Writes

Atomic file persistence, config.json mutations, symlink-safe remediation writes, and controlled cleanup.

### [`src/activity-log.js`](../src/activity-log.js)

| Symbol | Boundary |
| --- | --- |
| `appendActivity` | Appends one redacted JSON line to <configDir>/activity.jsonl through a single O_APPEND\|O_NOFOLLOW descriptor (0600), and while holding an O_EXCL writer lock atomically rewrites the file when it would exceed 500 entries or 512 KiB; writes nothing when activityLogEnabled is false. |
| `clearActivityLog` | Deletes <configDir>/activity.jsonl with unlink (never following a symlink to its target) for the explicit hm log --clear command, under the writer lock so an in-flight rotation cannot restore the deleted records. |
| `openActivityFd` | Opens activity.jsonl with O_NOFOLLOW on a single descriptor and fstat-validates it (regular file, single link, owned by the current user, mode 0600) so symlinks, FIFOs, and hard links are refused without a check-then-use race. |
| `readActivityLog` | Reads activity.jsonl through a single O_NOFOLLOW descriptor, refuses symlinks and non-regular files, and re-sanitizes every record before it is returned. |

### [`src/advisor-harnesses.js`](../src/advisor-harnesses.js)

| Symbol | Boundary |
| --- | --- |
| `applyHarnessRecommendations` | Creates a restorable backup snapshot via createBackupSnapshot() before atomically writing supported third-party harness configs with writeFileAtomic() (0600, fail-closed on backup failure unless --force / allowWithoutBackup is explicitly set). |
| `applySingleHarnessEdit` | Re-reads one target harness config without following symlinks, re-patches, and writes atomically with 0600 permissions (preserving NTFS DACLs on Windows). |

### [`src/advisor.js`](../src/advisor.js)

| Symbol | Boundary |
| --- | --- |
| `applyHmRecommendations` | Applies guided settings advisor recommendations and persists versioned decision metadata atomically via saveConfig(). |
| `dismissAdvisorUpgradeNotice` | Persists versioned dismissal of the settings advisor upgrade notice atomically via saveConfig(). |
| `resetAdvisorDecisions` | Clears persisted advisor decision state atomically via saveConfig(). |

### [`src/atomic-stage.js`](../src/atomic-stage.js)

| Symbol | Boundary |
| --- | --- |
| `reapAbandonedStages` | Removes sibling temp files for the same destination after their local writer exits. |

### [`src/backup-rebase.js`](../src/backup-rebase.js)

| Symbol | Boundary |
| --- | --- |
| `restoreRebasedSnapshot` | Re-maps Manifest v2 logical paths to target host roots, checks OS compatibility and path boundaries, and writes restored files atomically. |

### [`src/backup-restore-io.js`](../src/backup-restore-io.js)

| Symbol | Boundary |
| --- | --- |
| `applyRestore` | Writes relative to a pinned parent directory. Rechecks link identity before replacement and live file contents before atomic publication. |

### [`src/backup/restore.js`](../src/backup/restore.js)

| Symbol | Boundary |
| --- | --- |
| `restoreBackupSnapshot` | Restores files atomically after a safety snapshot. Replaces destination links and junctions before writing and excludes protected auth paths. |

### [`src/cache-prune.js`](../src/cache-prune.js)

| Symbol | Boundary |
| --- | --- |
| `pruneHarnessCacheSafe` | Deletes entries only inside verified non-symlink harness cache subdirectories under HOME or LOCALAPPDATA, preserving recent files when `minAgeMs` is set. |

### [`src/cache-wipe-lock-async.js`](../src/cache-wipe-lock-async.js)

| Symbol | Boundary |
| --- | --- |
| `runCacheWipeLockAsync` | Acquires and releases an exclusive 0600 per-directory lockfile under the validated private coordination directory using non-blocking timer retries, holding exclusion until the callback settles. |

### [`src/cli/backup-path-hygiene.js`](../src/cli/backup-path-hygiene.js)

| Symbol | Boundary |
| --- | --- |
| `runPathHygieneRestore` | Restores only the current Windows User PATH from a hash-checked Doctor receipt after confirmation and raw value and kind checks. |

### [`src/cli/bug-report.js`](../src/cli/bug-report.js)

| Symbol | Boundary |
| --- | --- |
| `resolveSafeSavePath` | Validates local output paths for hm bug-report --save, rejecting UNC/WSL paths, directories, and symlinked files or parent directories. |

### [`src/cli/config.js`](../src/cli/config.js)

| Symbol | Boundary |
| --- | --- |
| `isSafePurgeDir` | Verifies that hm config purge targets only an owned harness-mgr directory and never a root, home, or symlinked path. |
| `persistConfigOrFail` | Persists CLI config mutations via saveConfigSafe and reports structured write failures. |

### [`src/cli/log.js`](../src/cli/log.js)

| Symbol | Boundary |
| --- | --- |
| `cmdLog` | Implements hm log: prints the re-sanitized activity log (text or JSON) and deletes activity.jsonl only for `clear` / legacy `--clear` after an interactive confirmation or an explicit --yes, and after a pre-mutation backup (or --force). |

### [`src/cli/sbom.js`](../src/cli/sbom.js)

| Symbol | Boundary |
| --- | --- |
| `cmdSbom` | Writes redacted CycloneDX 1.6 SBOM files atomically (0600) only after fail-closed secret scanning and symlink/UNC refusal. |

### [`src/cli/shared/context.js`](../src/cli/shared/context.js)

| Symbol | Boundary |
| --- | --- |
| `withCliActivity` | Wraps mutating CLI commands so each appends one secret-redacted record to activity.jsonl; an append failure never changes the command result or exit code. |

### [`src/clone/apply-helpers.js`](../src/clone/apply-helpers.js)

| Symbol | Boundary |
| --- | --- |
| `applyCloneMcps` | Wires catalog and custom MCP server definitions into user-level harness configs atomically (0600) while preserving ${VAR} env placeholders (#613). |
| `applyCloneSkills` | Restores custom local skills into ~/.agents/skills and merges .skill-lock.json atomically (0600) before linking skills into harnesses (#617). |
| `applyCloneStatuslinePatches` | Patches native statusline keys in harness configs atomically (0600) when --only statuslines runs without overwriting unrelated settings. |

### [`src/clone/apply.js`](../src/clone/apply.js)

| Symbol | Boundary |
| --- | --- |
| `applyClonePlan` | Executes staged setup clone after taking a mandatory #259 pre-clone CAS backup and running post-clone hm doctor verification. |
| `writePlannedFileSafe` | Atomically restores a rebased setup file after checking auth exclusions and verifying no symlinked ancestor escape. |

### [`src/clone/bundle.js`](../src/clone/bundle.js)

| Symbol | Boundary |
| --- | --- |
| `writeSetupBundleFile` | Writes .hmbundle files atomically with mode 0600 after refusing symlink destinations. |

### [`src/config.js`](../src/config.js)

| Symbol | Boundary |
| --- | --- |
| `loadConfig` | Reads config.json and performs one-time legacy harness-manager directory migration when no explicit config directory override is provided. |
| `replaceConfigSafe` | Atomically replaces config.json with a normalized full configuration object without preserving stale or unknown keys. |
| `saveConfigSafe` | Validates and atomically persists partial config.json updates with symlink traversal protection and structured error reporting. |

### [`src/coord-parents.js`](../src/coord-parents.js)

| Symbol | Boundary |
| --- | --- |
| `coordParentCandidates` | Selects an ACL-checked OS account profile on Windows or a user-owned POSIX parent with protected ancestry. Never falls back to the process temp directory. |

### [`src/discover-subscriptions.js`](../src/discover-subscriptions.js)

| Symbol | Boundary |
| --- | --- |
| `persistCachedFeed` | Atomically persists schema-validated Discover feed snapshots under a per-cache lock with mode 0600. |
| `validateAndAddCustomFeed` | Validates a custom feed URL over HTTPS against the Feed JSON schema before caching and writing config.json (0600). |

### [`src/doctor-bundle.js`](../src/doctor-bundle.js)

| Symbol | Boundary |
| --- | --- |
| `writeOfflineDoctorBundle` | Writes strictly redacted offline diagnostic bundles atomically with mode 0600 after passing the pre-save redaction self-check, refusing symlinks and remote/UNC paths. |

### [`src/doctor-fix-dup-paragraph.js`](../src/doctor-fix-dup-paragraph.js)

| Symbol | Boundary |
| --- | --- |
| `applyDuplicateParagraphFix` | Backs up, re-checks hashes, then atomically rewrites, deletes, or symlinks the planned instruction files. |

### [`src/doctor/cli-fix-report.js`](../src/doctor/cli-fix-report.js)

| Symbol | Boundary |
| --- | --- |
| `saveFailureDraftIfRequested` | Writes redacted Doctor fix failure drafts atomically with mode 0600 inside the verified real parent directory, using the pre-fix expectedHash and re-verifying ancestor/directory identity before publication. |

### [`src/doctor/fix-instruction-findings.js`](../src/doctor/fix-instruction-findings.js)

| Symbol | Boundary |
| --- | --- |
| `applyDanglingFix` | Removes only a dangling instruction symlink whose identity and link target still match the snapshot. |

### [`src/doctor/fix-text.js`](../src/doctor/fix-text.js)

| Symbol | Boundary |
| --- | --- |
| `applyText` | Rechecks the source and target around a verified backup before atomically publishing a 0600 Doctor edit. |

### [`src/doctor/fixers/cleanup.js`](../src/doctor/fixers/cleanup.js)

| Symbol | Boundary |
| --- | --- |
| `applyStaleLockFix` | Deletes a lockfile after re-checking that it is stale. |

### [`src/doctor/fixers/hm-shadowed-execute.js`](../src/doctor/fixers/hm-shadowed-execute.js)

| Symbol | Boundary |
| --- | --- |
| `acquireHmCleanupLock` | Creates, reclaims, and removes the exclusive lockfile for shadowed hm install cleanup. |
| `executeHmShadowedFixLocked` | Deletes shadowed hm install files and directories after confirmation-time safety checks.; Runs package-manager or elevated removal commands with shell: false for shadowed hm installs. |

### [`src/doctor/fixers/hook-crlf.js`](../src/doctor/fixers/hook-crlf.js)

| Symbol | Boundary |
| --- | --- |
| `applyHookCrlfFix` | Atomically rewrites a hook script with LF line endings. |

### [`src/doctor/fixers/index.js`](../src/doctor/fixers/index.js)

| Symbol | Boundary |
| --- | --- |
| `applyDoctorFix` | Executes planned Doctor remediations (config rewrites, chmod 0600 auth fixes, CRLF stripping, PATH cleanup, and lock removal) with pre-mutation backups, immediate post-fix verification, and structured secret-redacted ledger logging. |

### [`src/doctor/fixers/lsp.js`](../src/doctor/fixers/lsp.js)

| Symbol | Boundary |
| --- | --- |
| `applyLspUnwiredFix` | Adds a catalog language server to the OpenCode and Claude Code LSP configs after a strict pre-mutation backup; never replaces a different existing entry. |

### [`src/doctor/fixers/mcp-windows.js`](../src/doctor/fixers/mcp-windows.js)

| Symbol | Boundary |
| --- | --- |
| `applyMcpWindowsFix` | Atomically rewrites an MCP config file with the planned Windows command wrapper. |

### [`src/doctor/fixers/path-hygiene.js`](../src/doctor/fixers/path-hygiene.js)

| Symbol | Boundary |
| --- | --- |
| `applyPathHygieneFix` | Writes a 0600 record of the user PATH and snapshots it into the backup store before replacing it. |

### [`src/doctor/fixers/shared.js`](../src/doctor/fixers/shared.js)

| Symbol | Boundary |
| --- | --- |
| `verifyNoSymlinkedAncestors` | Verifies that a mutation target and all ancestors inside a trusted root contain no symlinks or junctions and stay within the root realpath. |

### [`src/doctor/fixers/skill-drift.js`](../src/doctor/fixers/skill-drift.js)

| Symbol | Boundary |
| --- | --- |
| `applySkillDriftResolutions` | Replaces stale skill copies with a link to, or a copy of, the canonical skill after a verified backup. |
| `createSkillHarnessLink` | Creates a skill link or copy in a trusted harness skill root; never overwrites an existing entry. |

### [`src/doctor/fixers/skill-duplicate.js`](../src/doctor/fixers/skill-duplicate.js)

| Symbol | Boundary |
| --- | --- |
| `applySkillDuplicateFix` | Replaces a duplicate skill directory with a link to the canonical copy, or deletes it, with rollback. |

### [`src/doctor/fixers/state-bloat.js`](../src/doctor/fixers/state-bloat.js)

| Symbol | Boundary |
| --- | --- |
| `applyStateBloatFix` | Deletes planned stale state files and atomically writes the related records. |
| `removeEmptiedParentDirs` | Removes only parent directories that a prune left empty. |

### [`src/doctor/mcp-hm.js`](../src/doctor/mcp-hm.js)

| Symbol | Boundary |
| --- | --- |
| `applyHmLauncherFix` | Replans a stale global hm launcher, takes a strict backup, and replaces only the hash-matched config. |

### [`src/doctor/path-check.js`](../src/doctor/path-check.js)

| Symbol | Boundary |
| --- | --- |
| `silencePathCheck` | Atomically writes silenced install-set fingerprints to <configDir>/path-check.json (mode 0600). |

### [`src/doctor/replace-existing.js`](../src/doctor/replace-existing.js)

| Symbol | Boundary |
| --- | --- |
| `replaceExisting` | Uses a system tool for atomic replacement and retains the displaced file until its identity and contents match the preview. |

### [`src/dotfiles/export.js`](../src/dotfiles/export.js)

| Symbol | Boundary |
| --- | --- |
| `exportDotfiles` | Writes allowlisted, secret-redacted agent dotfiles into the chosen export directory. |

### [`src/dotfiles/link-ops.js`](../src/dotfiles/link-ops.js)

| Symbol | Boundary |
| --- | --- |
| `applyCrossPlatformLink` | Creates parent directories and replaces an allowlisted host target with a link or copy, setting the original aside first. |
| `copyDirectorySafe` | Creates directories and atomically writes each file of a validated tree into the target without following symlinks. |
| `createLinkAt` | Creates a symlink, junction, or exclusive copy at a dotfile target path. |
| `publishStagedExclusive` | Moves a staged replacement into a target path only while that path is empty. |
| `removeCreatedCopy` | Removes a partial directory copy that this link attempt created. |
| `removeExistingTarget` | Deletes an existing file, symlink, junction, or directory at a link target before re-linking. |
| `restoreAside` | Moves a set-aside original back to its target path without overwriting a newer file. |
| `writeFileExclusive` | Creates a file with the wx flag so it never replaces an existing file, removing it again on a failed write. |

### [`src/dotfiles/link.js`](../src/dotfiles/link.js)

| Symbol | Boundary |
| --- | --- |
| `unlinkDotfilesUnlocked` | Renames hm-managed link targets aside, removes them, and restores the originals. |

### [`src/dotfiles/protect.js`](../src/dotfiles/protect.js)

| Symbol | Boundary |
| --- | --- |
| `protectDotfilesSource` | Writes a managed .gitignore block and an optional .git/hooks/pre-commit file inside the dotfiles source repository. |

### [`src/dotfiles/state.js`](../src/dotfiles/state.js)

| Symbol | Boundary |
| --- | --- |
| `saveDotfilesState` | Atomically writes <configDir>/dotfiles-state.json with mode 0600. |
| `withDotfilesLock` | Creates and removes the exclusive <configDir>/dotfiles.lock file that serializes dotfiles mutations. |

### [`src/dotfiles/wsl.js`](../src/dotfiles/wsl.js)

| Symbol | Boundary |
| --- | --- |
| `syncWslDotfiles` | Writes allowlisted, redacted host dotfiles into WSL distros, backing up replaced files inside the distro; never mutates host files. |

### [`src/ecosystem/lazy-load-toggles.js`](../src/ecosystem/lazy-load-toggles.js)

| Symbol | Boundary |
| --- | --- |
| `applyFrontmatterToggle` | Applies a planned Cursor .mdc or Claude SKILL.md lazy-load frontmatter edit behind a verified #259 backup, TOCTOU check, and atomic 0600 write. |

### [`src/ecosystem/skill-split.js`](../src/ecosystem/skill-split.js)

| Symbol | Boundary |
| --- | --- |
| `applySkillSplit` | Splits a monolithic local SKILL.md into references/<slug>.md files behind a verified #259 pre-mutation backup, TOCTOU hash check, and atomic 0600 writes. |

### [`src/error-journal.js`](../src/error-journal.js)

| Symbol | Boundary |
| --- | --- |
| `clearErrorJournal` | Deletes <configDir>/errors.jsonl with unlink (never following a symlink) for the explicit hm errors clear command, under the writer lock. |
| `patchErrorEntries` | Updates the state and linked GitHub issue fields of existing errors.jsonl records through the locked atomic rewrite. |
| `readErrorJournal` | Reads errors.jsonl through a single O_NOFOLLOW descriptor, refuses symlinks, hard links, foreign-owned and non-regular files, and re-sanitizes every record before it is returned. |
| `recordError` | Records one redacted, fingerprinted error in errors.jsonl (0600), merging repeats into one record; writes nothing when errorJournalEnabled is false or under an unisolated test runner. |
| `updateErrorJournal` | Rewrites <configDir>/errors.jsonl atomically with mode 0600 while holding an O_EXCL writer lock, keeping at most 200 redacted records. |

### [`src/exclusive-file.js`](../src/exclusive-file.js)

| Symbol | Boundary |
| --- | --- |
| `removeOwnedFile` | Checks the file type, device, inode and creation time before each unlink attempt. |
| `writeExclusiveFile` | Creates an exclusive file with mode 0600 by default, records its identity and closes the descriptor once. |

### [`src/file-lock.js`](../src/file-lock.js)

| Symbol | Boundary |
| --- | --- |
| `acquireWriterLock` | Creates, removes, and takes over stale lock files beside activity.jsonl and config.json with O_CREAT\|O_EXCL, deleting only a lock it owns or has verified as abandoned. |

### [`src/fleet/registry.js`](../src/fleet/registry.js)

| Symbol | Boundary |
| --- | --- |
| `writeFleetRegistry` | Writes the local fleet host registry (<configDir>/fleet/hosts.json) atomically with mode 0600 inside a private directory without altering permissions of existing parent directories, storing zero secrets or bearer tokens. |

### [`src/fs-safe.js`](../src/fs-safe.js)

| Symbol | Boundary |
| --- | --- |
| `releaseFileLock` | Removes a PID lockfile only when its owner record matches this process and token. |
| `tryCreateLockFile` | Creates an exclusive 0600 PID lockfile and checks ownership before cleanup on write or close failure. |
| `writeFileAtomic` | Atomically writes files via exclusive sibling temp files (O_CREAT\|O_EXCL), explicit POSIX mode 0600, fsync, and bounded Windows rename retries. |

### [`src/inventory-cache.js`](../src/inventory-cache.js)

| Symbol | Boundary |
| --- | --- |
| `invalidateInventoryCache` | Unlinks `<configDir>/inventory-cache.json`, or atomically rewrites it (mode 0600) without the invalidated buckets or item IDs. |
| `loadInventoryCache` | Reads `<configDir>/inventory-cache.json` through a single O_NOFOLLOW file descriptor (fstat-checked regular file, owner match, 2 MB cap) and re-applies the display-field allowlist to the parsed content. |
| `saveInventoryCache` | Writes allowlisted inventory display metadata to `<configDir>/inventory-cache.json` via an exclusive temp file, mode 0600, fsync, and atomic rename; refuses to write when any key or value looks sensitive. |

### [`src/local-data.js`](../src/local-data.js)

| Symbol | Boundary |
| --- | --- |
| `clearLocalCachesAndActivityLog` | Validates config, cache, and protected backup roots before deleting hm-owned local cache files and activity.jsonl without following symlinks while preserving config.json, themes, and backups. |

### [`src/lsp-install.js`](../src/lsp-install.js)

| Symbol | Boundary |
| --- | --- |
| `writeLspConfigFile` | Writes one planned OpenCode or Claude Code LSP config file inside `root` with an atomic, hash-checked 0600 replace; refuses symlinked targets. |

### [`src/mcp-confirmed-fix.js`](../src/mcp-confirmed-fix.js)

| Symbol | Boundary |
| --- | --- |
| `handleConfirmedFix` | Applies one signed Doctor text transaction after a fresh scan, under a writer lock with mandatory backup and post-write checks. |

### [`src/mcp-install.js`](../src/mcp-install.js)

| Symbol | Boundary |
| --- | --- |
| `applyMcpInstallPlan` | Writes MCP server entries into user-level harness configs (~/.claude.json, ~/.codex/config.toml or $CODEX_HOME/config.toml, ~/.gemini/settings.json, ~/.gemini/config/mcp_config.json, ~/.cursor/mcp.json, ~/.config/opencode/opencode.json[c] or $XDG_CONFIG_HOME/opencode/opencode.json[c]) with hash-guarded atomic 0600 writes after one pre-mutation backup; env values are written only as ${VAR} references. |
| `applyMcpUninstallPlan` | Removes catalog MCP server entries from user-level harness configs (~/.claude.json, ~/.codex/config.toml or $CODEX_HOME/config.toml, ~/.gemini/settings.json, ~/.gemini/config/mcp_config.json, ~/.cursor/mcp.json, ~/.config/opencode/opencode.json[c] or $XDG_CONFIG_HOME/opencode/opencode.json[c]) with hash-guarded atomic 0600 writes after one pre-mutation backup; unrelated entries and settings are kept. |
| `runMcpConfigure` | Registers a catalog MCP server into the selected user-level harness configs after one #259 pre-mutation snapshot; never replaces an existing same-name entry without force and never writes env values. |

### [`src/node-runtime.js`](../src/node-runtime.js)

| Symbol | Boundary |
| --- | --- |
| `writeNodeLtsCache` | Atomically writes the sanitized node-lts.json Active LTS cache (mode 0600) under the hm cache directory. |

### [`src/node-tarball-update.js`](../src/node-tarball-update.js)

| Symbol | Boundary |
| --- | --- |
| `updateNodeTarball` | Downloads the exact official Node.js release archive and SHA-256 manifest over HTTPS without redirects. Extracts only after checksum verification.; Stages under the user's .local/share, preserves the old install, and replaces owned .local/bin symlinks by rename with rollback. |

### [`src/physical-dir.js`](../src/physical-dir.js)

| Symbol | Boundary |
| --- | --- |
| `ensurePhysicalDir` | Walks every existing path component from the filesystem root with lstat and refuses user-made symlinks and junctions before it creates the directory with mkdir (0700), then re-checks the full chain. |

### [`src/platform.js`](../src/platform.js)

| Symbol | Boundary |
| --- | --- |
| `acquireExclusiveBackupMigrationLock` | Creates the exclusive backup migration lockfile. |
| `copyDirNoFollowSafe` | Recursively copies a directory without following symlinks. |
| `copyFileSingleFdNoFollow` | Copies one file into place without following symlinks. |
| `ensureSafeTargetDir` | Creates a 0700 migration target directory. |
| `migrateLegacyDirPair` | Moves a legacy hm directory to its new location and removes the emptied source. |
| `tryReclaimStaleBackupLockLocal` | Writes a reclaim marker and deletes a stale backup migration lock. |

### [`src/publish-no-replace.js`](../src/publish-no-replace.js)

| Symbol | Boundary |
| --- | --- |
| `publishNoReplace` | Uses a bounded system helper and a native no-replace move to publish a complete sibling or child-staged temp on filesystems without hard links. |

### [`src/registry.js`](../src/registry.js)

| Symbol | Boundary |
| --- | --- |
| `writeCachedRemoteRegistry` | Atomically writes schema-validated remote registry snapshots to per-URL SHA-256 cache files with mode 0600 and bounded cache pruning. |

### [`src/remote/compare-bridge.js`](../src/remote/compare-bridge.js)

| Symbol | Boundary |
| --- | --- |
| `applyCompareSelection` | Applies only explicitly allowlisted non-auth compared rules/configs atomically with mode 0600 after taking a #259 pre-mutation backup, refusing untrusted peer paths, auth files, symlink escapes, and placeholder overwrites without --force. |
| `exportGoldSetupManifest` | Writes a redacted Gold Setup manifest atomically with mode 0600, refusing symlinked destinations. |

### [`src/remote/protocol.js`](../src/remote/protocol.js)

| Symbol | Boundary |
| --- | --- |
| `writeSessionDescriptor` | Writes local remote session descriptor files atomically with mode 0600 inside a private 0700/ACL-protected session directory. |

### [`src/remove-verified-entry.js`](../src/remove-verified-entry.js)

| Symbol | Boundary |
| --- | --- |
| `removeVerifiedEntry` | Moves a single entry to a private sibling directory, verifies it before unlink, and preserves concurrent replacements. |

### [`src/repro/auto-sbom.js`](../src/repro/auto-sbom.js)

| Symbol | Boundary |
| --- | --- |
| `maybeUpdateAutoSbom` | Atomically persists redacted local CycloneDX SBOM (0600) only when the normalized inventory hash changes, skipping read-only, sandbox, and opted-out runs. |

### [`src/repro/overlay.js`](../src/repro/overlay.js)

| Symbol | Boundary |
| --- | --- |
| `readReproOverlay` | Loads a read-only HM_REPRO_OVERLAY snapshot for cross-OS replay, stripping executable actions to display-only fields and refusing symlinks, UNC paths, oversized files, and paths outside HM_SANDBOX_ROOT. |

### [`src/repro/provision-apply.js`](../src/repro/provision-apply.js)

| Symbol | Boundary |
| --- | --- |
| `applyProvisionConfigs` | Applies allowlisted redacted config files atomically (0600) with symlink containment, pre-mutation backup, and no-clobber default. |
| `writeProvisionScriptFile` | Writes emitted provisioning scripts atomically (0600/0700) through a pinned directory handle after refusing UNC paths, symlinks, symlinked ancestors, input-bundle overlaps, and directories. |

### [`src/sandbox-probes.js`](../src/sandbox-probes.js)

| Symbol | Boundary |
| --- | --- |
| `cleanupIdentityCheckedDir` | Removes only the identity-verified temporary probe directory created by `createPrivateProbeCwd` without following symlinks or deleting replaced directories. |

### [`src/self-update/apply-release.js`](../src/self-update/apply-release.js)

| Symbol | Boundary |
| --- | --- |
| `runReleaseSelfUpdate` | Stages the verified release installer script in a private temp directory, runs the non-interruptible swap, and verifies the resulting hm version. |

### [`src/self-update/npm-staging.js`](../src/self-update/npm-staging.js)

| Symbol | Boundary |
| --- | --- |
| `removeVerifiedCollidingLauncher` | Atomically stages, verifies ownership of, and removes or restores colliding hm launchers during npm self-update without following foreign UNC paths. |

### [`src/sessions.js`](../src/sessions.js)

| Symbol | Boundary |
| --- | --- |
| `pruneHarnessCache` | Deletes entries only inside the designated cache subdirectories of a harness. |
| `writeMacCommandLauncher` | Writes a private, self-deleting launcher script to a temporary directory. |

### [`src/skill-drift.js`](../src/skill-drift.js)

| Symbol | Boundary |
| --- | --- |
| `applySkillDriftPlans` | Replaces stale skill directories with a link to, or a copy of, the canonical skill after a verified backup. |
| `placeSkillLink` | Creates a skill link or copy in a trusted harness skill root; never overwrites an existing entry. |

### [`src/skill-install.js`](../src/skill-install.js)

| Symbol | Boundary |
| --- | --- |
| `applySkillHarnessLinks` | Links catalog skills into harness skill roots; replaced copies are backed up first. |

### [`src/skill-size-actions.js`](../src/skill-size-actions.js)

| Symbol | Boundary |
| --- | --- |
| `actOnLargeSkill` | Previews or applies an explicit Tier 2 skill action. Checks the pre-mutation backup before creating links, removing managed skill entries or writing an owner-only keep record. |

### [`src/skill-uninstall.js`](../src/skill-uninstall.js)

| Symbol | Boundary |
| --- | --- |
| `applySkillUninstallPlan` | Deletes ~/.agents/skills/<name> trees and the harness skill links that point at them, and rewrites ~/.agents/.skill-lock.json atomically with mode 0600, after one pre-mutation backup; separate copies and foreign links are kept. |

### [`src/statusline/model.js`](../src/statusline/model.js)

| Symbol | Boundary |
| --- | --- |
| `saveCanonicalStatusline` | Atomically writes the canonical statusline.json in the hm config directory with mode 0600. |

### [`src/statusline/sync.js`](../src/statusline/sync.js)

| Symbol | Boundary |
| --- | --- |
| `saveState` | Atomically writes statusline-sync-state.json (fragment hashes only) with mode 0600. |
| `syncStatuslines` | Rewrites only the statusline key of harness configs after a pre-mutation backup, hash-guarded and atomic with mode 0600; refuses symlinked targets. |

### [`src/sync/drift-store.js`](../src/sync/drift-store.js)

| Symbol | Boundary |
| --- | --- |
| `recoverStaleBaselinesLock` | Removes a stale sync baseline lock while holding an exclusive recovery marker. |
| `saveSyncBaselines` | Atomically writes sync-baselines.json with mode 0600 and a size cap. |
| `updateSyncBaselines` | Atomically merges baseline updates into sync-baselines.json under the lock. |
| `withBaselinesLock` | Creates and removes the exclusive lockfile next to sync-baselines.json. |
| `writeManagedFileAtomic` | Atomically writes a managed file inside the project root and rejects symlink escapes. |

### [`src/sync/rules-managed.js`](../src/sync/rules-managed.js)

| Symbol | Boundary |
| --- | --- |
| `deleteOrphanedRulesTarget` | Deletes a pruned rules target only after a hash and identity recheck; the final unlink is by path, so a same-directory writer racing it can still swap the file. |

### [`src/troubleshoot-session.js`](../src/troubleshoot-session.js)

| Symbol | Boundary |
| --- | --- |
| `appendFieldFixRecord` | Appends strictly redacted field-fix records to a capped 0600 JSONL log using writer locking and atomic writes while rejecting symlinks. |
| `createTroubleshootSession` | Creates 0700/0600 isolated troubleshooting scratch directories with atomic file writes and auto-prunes expired sessions. |
| `enqueueTroubleshootOutboxEvent` | Atomically enqueues secret-redacted 0600 JSON events into a verified session's outbox with pending-count and byte caps. |
| `pruneExpiredTroubleshootSessions` | Prunes expired 24-hex troubleshooting sandbox directories inside the sessions root without following symlinks. |

### [`src/tui/actions/activity.js`](../src/tui/actions/activity.js)

| Symbol | Boundary |
| --- | --- |
| `recordTuiActivity` | Appends one secret-redacted TUI activity record to activity.jsonl (honoring activityLogEnabled) and never throws into the TUI event loop. |
| `recordTuiNotice` | Appends one secret-redacted TUI notice (`action: 'notice'`) to activity.jsonl when activityLogEnabled is not false, skipping policy-only noise and rapid duplicates, and never throws into the TUI event loop. |

### [`src/tui/actions/cleanup.js`](../src/tui/actions/cleanup.js)

| Symbol | Boundary |
| --- | --- |
| `createCleanupActions` | Deletes duplicate skill directories and stale lockfiles after confirmation and safety re-checks. |

### [`src/tui/actions/error-inbox.js`](../src/tui/actions/error-inbox.js)

| Symbol | Boundary |
| --- | --- |
| `dismissRecordedError` | Marks the selected recorded error dismissed in errors.jsonl so it is never uploaded. |

### [`src/tui/handoff.js`](../src/tui/handoff.js)

| Symbol | Boundary |
| --- | --- |
| `startInteractiveHandoff` | Spawns and supervises an interactive troubleshooting agent with shell: false.; Creates and removes a temporary status file for the supervised handoff. |

### [`src/uninstall.js`](../src/uninstall.js)

| Symbol | Boundary |
| --- | --- |
| `runUninstall` | Uninstalls one catalog MCP server, skill, utility, LSP, desktop app or harness after a required pre-mutation backup; refuses hm itself. |

### [`src/updater/cleanup.js`](../src/updater/cleanup.js)

| Symbol | Boundary |
| --- | --- |
| `cleanLeftoverArtifacts` | Deletes approved leftover .old/.broken backup binaries while retaining the newest rollback copy unless purged. |

### [`src/updater/npm-scripts-approve.js`](../src/updater/npm-scripts-approve.js)

| Symbol | Boundary |
| --- | --- |
| `approveAndRebuildNpmScripts` | Approves version-pinned npm 11.20+ install scripts in a verified local prefix with shell: false and atomic package.json policy rollback on mismatch or failure. |

### [`src/updater/user-path.js`](../src/updater/user-path.js)

| Symbol | Boundary |
| --- | --- |
| `addDirToUserPath` | Appends a validated directory entry to the user's POSIX shell profile (single-FD a+ read/append) or Windows User PATH via PowerShell. |

### [`src/versions.js`](../src/versions.js)

| Symbol | Boundary |
| --- | --- |
| `writeVersionCache` | Sanitizes and atomically writes version-cache.json with mode 0600. |

### [`src/win-device-names.js`](../src/win-device-names.js)

| Symbol | Boundary |
| --- | --- |
| `assertNotWindowsReservedPath` | Refuses filesystem targets containing Windows reserved device name segments (CON, PRN, AUX, NUL, COM1-9, LPT1-9). |
| `isWindowsReservedDeviceName` | Detects Windows reserved DOS device names across case, extensions, trailing dots/spaces, and NTFS streams. |

### [`src/windows-coord-helper-worker.js`](../src/windows-coord-helper-worker.js)

| Symbol | Boundary |
| --- | --- |
| `createPersistentPowerShellClient` | Spawns one persistent `<kernel SystemRoot>\\System32\\WindowsPowerShell\\v1.0\\powershell.exe` helper (shell: false, -NoProfile) to verify Windows coordination directory ACLs, owners, and reparse points without per-call startup overhead. |

### [`src/wsl.js`](../src/wsl.js)

| Symbol | Boundary |
| --- | --- |
| `saveWslDistroCache` | Atomically writes the WSL distro inventory cache file. |

<a id="wsl-probe"></a>
## `wsl-probe` - WSL Probing

Read-only WSL distro enumeration, batched Linux inventory probes, and explicit distro termination/shutdown.

### [`src/dotfiles/wsl-transport.js`](../src/dotfiles/wsl-transport.js)

| Symbol | Boundary |
| --- | --- |
| `listWslDistrosResolved` | Runs the resolved wsl.exe --list --verbose without starting stopped distros. |
| `probeWslDistroDotfiles` | Runs a read-only dotfile probe inside one WSL distro through the resolved wsl.exe with shell: false. |

### [`src/inventory-cache.js`](../src/inventory-cache.js)

| Symbol | Boundary |
| --- | --- |
| `partitionWslPathDirs` | Classifies PATH entries by string pattern only (`/mnt/<drive>`); performs no filesystem access. |

### [`src/remote/compare-wsl.js`](../src/remote/compare-wsl.js)

| Symbol | Boundary |
| --- | --- |
| `buildWslCompareProbeScript` | Probes only allowlisted non-auth dotfiles, global rules, skills, utilities, and shell profiles inside a WSL distro using bounded reads and base64 framing. |
| `collectWslInventorySnapshot` | Collects a read-only, strictly redacted WSL distro inventory via wsl.exe with shell: false and --noprofile --norc, never reading protected auth files. |

### [`src/updater/actions.js`](../src/updater/actions.js)

| Symbol | Boundary |
| --- | --- |
| `updateWslHarness` | Executes a harness update inside a specified WSL distribution via wsl.exe with bash pipefail wrapping (refused when offline mode is active). |

### [`src/wsl.js`](../src/wsl.js)

| Symbol | Boundary |
| --- | --- |
| `buildWslProbeScript` | Builds a bounded read-only bash inventory script from allowlisted catalog binary names for probing inside a WSL distro. |
| `listWslDistros` | Runs wsl.exe --list --verbose read-only to enumerate WSL distributions and running states without waking stopped WSL2 VMs. |
| `scanRunningWslDistros` | Probes only already-running WSL distributions and returns cached results for stopped distros without starting stopped VMs. |
| `scanWslDistro` | Executes the batched read-only bash probe inside a specified WSL distribution via wsl.exe and caches complete inventory results. |
| `shutdownWsl` | Shuts down all running WSL2 distributions and the WSL2 lightweight VM via wsl.exe --shutdown. |
| `terminateWslDistro` | Terminates a single running WSL distribution via wsl.exe --terminate. |

<a id="self-update"></a>
## `self-update` - Self-Update

Install-mode classification, release version checks, and verified in-place upgrades for git, release, and npm installs.

### [`src/cli/update-plan.js`](../src/cli/update-plan.js)

| Symbol | Boundary |
| --- | --- |
| `buildSelfUpdatePreview` | Builds read-only self-update dry-run plans (planned commands, versions, and manual/skipped states) without executing any updater or mutating local installs. |

### [`src/self-update/apply-npm.js`](../src/self-update/apply-npm.js)

| Symbol | Boundary |
| --- | --- |
| `runNpmSelfUpdate` | Runs verified global npm self-update with sanitized PATH, atomic EEXIST collision staging/rollback, and post-update verification. |

### [`src/self-update/apply-release.js`](../src/self-update/apply-release.js)

| Symbol | Boundary |
| --- | --- |
| `runReleaseSelfUpdate` | Stages the verified release installer script in a private temp directory, runs the non-interruptible swap, and verifies the resulting hm version. |

### [`src/self-update/apply.js`](../src/self-update/apply.js)

| Symbol | Boundary |
| --- | --- |
| `runSelfUpdate` | Updates hm in place for verified git checkouts, release-installer archives, or global npm installs while refusing dirty trees, downgrades, and unmanaged directories. |

### [`src/self-update/check.js`](../src/self-update/check.js)

| Symbol | Boundary |
| --- | --- |
| `checkSelfUpdate` | Queries npm registry or GitHub Releases (with anonymous fallback and redirect probe) for newer hm versions and caches results locally. |

### [`src/self-update/detect.js`](../src/self-update/detect.js)

| Symbol | Boundary |
| --- | --- |
| `detectInstallMode` | Classifies the active hm installation using Git, Homebrew, WinGet, release installer, and global npm markers. WinGet paths select manual upgrade guidance only. |

### [`src/self-update/npm-staging.js`](../src/self-update/npm-staging.js)

| Symbol | Boundary |
| --- | --- |
| `removeVerifiedCollidingLauncher` | Atomically stages, verifies ownership of, and removes or restores colliding hm launchers during npm self-update without following foreign UNC paths. |

### [`src/self-update/subprocess-env.js`](../src/self-update/subprocess-env.js)

| Symbol | Boundary |
| --- | --- |
| `runDetachedPosixStreamingCommand` | Spawns detached POSIX self-update installer or package-manager commands with shell: false and sanitized environment. |

<a id="remote-control"></a>
## `remote-control` - Remote Control

Opt-in local IPC and HTTP(S) TUI debug server, constant-time bearer auth, headless spawning, and client RPC.

### [`src/cli/dispatch.js`](../src/cli/dispatch.js)

| Symbol | Boundary |
| --- | --- |
| `dispatchCommand` | Parses CLI/TUI startup flags, forwards opt-in remote-control server options to runTui, and dispatches subcommands. |

### [`src/cli/remote.js`](../src/cli/remote.js)

| Symbol | Boundary |
| --- | --- |
| `cmdRemote` | Dispatches hm remote client subcommands (refused under the kill-switch), sanitizes all server-returned text, withholds spawn tokens unless --show-token (or writes a 0600 --token-file), and replays only confirmed navigation steps against headless sessions. |

### [`src/fleet/transport.js`](../src/fleet/transport.js)

| Symbol | Boundary |
| --- | --- |
| `openStdioRpcClient` | Spawns shell-free (shell: false) ssh/wsl/docker stdio RPC subprocesses with scrubbed env, SSH ForwardAgent=no/BatchMode=yes, stopped-WSL guard, and OSC-52 response sanitization. |

### [`src/remote/ansi-render.js`](../src/remote/ansi-render.js)

| Symbol | Boundary |
| --- | --- |
| `renderAnsiToPng` | Launches a locally installed Edge/Chromium without a shell, on a private temporary profile, to rasterize an already home-path-redacted screen capture. |

### [`src/remote/capability.js`](../src/remote/capability.js)

| Symbol | Boundary |
| --- | --- |
| `createMutationGate` | Refuses every host-mutating TUI action that originates from remote input (config writes, installs, updates, uninstalls, Doctor fixers, backup changes, agent and shell launches, external opens, GitHub issue creation) with MUTATION_FORBIDDEN unless the session was started with --remote-allow-mutations, which audit-logs each one. |

### [`src/remote/client.js`](../src/remote/client.js)

| Symbol | Boundary |
| --- | --- |
| `callRemote` | Sends authenticated JSON-RPC commands to a local IPC pipe/socket or remote HTTP(S) hm debug server. |
| `watchRemoteEvents` | Subscribes to authenticated NDJSON event streams from a local IPC or remote HTTP(S) hm instance. |

### [`src/remote/compare-bridge.js`](../src/remote/compare-bridge.js)

| Symbol | Boundary |
| --- | --- |
| `buildGoldSetupManifest` | Builds a strictly redacted, OS-neutral Gold Setup bridge manifest from selected compared items with zero auth files or raw secrets. |

### [`src/remote/compare.js`](../src/remote/compare.js)

| Symbol | Boundary |
| --- | --- |
| `compareInventories` | Compares two strictly redacted host inventory snapshots across tools, skills, MCPs, statuslines, global rules, configs, and shell profiles, emitting only redacted unified diffs and excluding protected auth paths. |

### [`src/remote/data-rpc.js`](../src/remote/data-rpc.js)

| Symbol | Boundary |
| --- | --- |
| `collectLocalInventorySnapshot` | Collects a read-only, strictly redacted local inventory snapshot (tools, skills, MCPs, statuslines, global rules, non-auth configs, shell profiles) with zero auth-file reads and deep secret scrubbing. |
| `handleRemoteDataRpc` | Serves typed read-only data RPCs over authenticated hm remote sessions using deeply-redacted source-host projections. |

### [`src/remote/headless.js`](../src/remote/headless.js)

| Symbol | Boundary |
| --- | --- |
| `runHeadlessRemoteTui` | Runs an interactive hm TUI on virtual TTY streams with opt-in remote control attached. |
| `spawnHeadlessRemoteProcess` | Spawns a detached headless hm remote TUI child process with shell: false and waits for its private session descriptor. |

### [`src/remote/policy.js`](../src/remote/policy.js)

| Symbol | Boundary |
| --- | --- |
| `getRemoteDisableReason` | Hard kill-switch: HM_NO_REMOTE (non-overridable), remoteControlEnabled: false, or an unparseable config.json disables every remote server and client entry point. |

### [`src/remote/protocol.js`](../src/remote/protocol.js)

| Symbol | Boundary |
| --- | --- |
| `readTrustedSessionDescriptor` | Accepts an explicit session descriptor only as the current user's private regular file (POSIX O_NOFOLLOW + fstat) or from the remote session directory with a trusted owner chain (Windows). |
| `verifyTokenConstantTime` | Performs constant-time SHA-256 bearer token verification via crypto.timingSafeEqual so token length and bytes never leak via timing. |
| `writeSessionDescriptor` | Writes local remote session descriptor files atomically with mode 0600 inside a private 0700/ACL-protected session directory. |

### [`src/remote/recorder.js`](../src/remote/recorder.js)

| Symbol | Boundary |
| --- | --- |
| `redactRecordedPayload` | Redacts remote input on ingest: typed/pasted text is dropped, keys entered into text fields are masked, and action values are secret- and home-path-redacted. |

### [`src/remote/sandbox.js`](../src/remote/sandbox.js)

| Symbol | Boundary |
| --- | --- |
| `createSandbox` | Creates a private temporary root for a sandbox session and removes only a root carrying its own owner marker. |

### [`src/remote/server.js`](../src/remote/server.js)

| Symbol | Boundary |
| --- | --- |
| `startRemoteControlServer` | Starts the opt-in IPC and HTTP(S) TUI debug server (refused under the kill-switch) with 256-bit bearer auth, browser and foreign-Host blocking, TLS 1.2+ LAN binds (insecure LAN is read-only, private-source only, and expires), rate, connection, subscriber and wait caps, 64 KiB body caps, and secret-redacted outputs. |

### [`src/remote/soak-session.js`](../src/remote/soak-session.js)

| Symbol | Boundary |
| --- | --- |
| `startIsolatedSession` | Spawns a headless hm session with a temporary home/config/cache; the soak run and the UX gallery sweep send it navigation, modal, and resize requests only. |

### [`src/remote/stdio-server.js`](../src/remote/stdio-server.js)

| Symbol | Boundary |
| --- | --- |
| `runStdioRpcServer` | Serves strictly read-only, deeply-redacted, OSC-52-sanitized F1 JSON-RPC 2.0 frames over stdin/stdout with zero network sockets and hard HM_NO_REMOTE / remoteControlEnabled enforcement. |

### [`src/remote/win-security.js`](../src/remote/win-security.js)

| Symbol | Boundary |
| --- | --- |
| `assertWindowsPipeServerIdentity` | Verifies a Windows named-pipe server's process ID and owning user SID against the session before the client sends its bearer token. |
| `runTrustedPowerShell` | Spawns `<kernel SystemRoot>\\System32\\WindowsPowerShell\\v1.0\\powershell.exe` (shell: false, -NoProfile, timeout) to read Windows owner SIDs and named-pipe server identity. |
| `runTrustedPowerShellAsync` | Asynchronously spawns `<kernel SystemRoot>\\System32\\WindowsPowerShell\\v1.0\\powershell.exe` (shell: false, -NoProfile, timeout, optional unref) without blocking the event loop. |
| `verifyWindowsPipeServerIdentity` | Verifies, through a long-lived trusted-root PowerShell helper, that a Windows named pipe's server is the session process and runs as the current user before the client sends its bearer token. |

<a id="telemetry"></a>
## `telemetry` - Telemetry

Opt-in telemetry boundaries.

### [`src/telemetry.js`](../src/telemetry.js)

| Symbol | Boundary |
| --- | --- |
| `buildTelemetryPayload` | Builds and schema-validates the minimal coarse-bucket telemetry preview payload while excluding all paths, arguments, hostnames, and machine identifiers. |
| `clearUsageStats` | Safely deletes usage-stats.json under the cache-wipe lock while refusing symlinks or non-regular files. |
| `recordTelemetryEvent` | Atomically persists allowlisted local usage counters to usage-stats.json (mode 0600) only after verifying opt-in and zero active suppression gates. |
| `resolveTelemetryPolicy` | Enforces strict default-off opt-in (config.telemetry === true) and hard suppression gates (DO_NOT_TRACK, HM_NO_TELEMETRY, CI, --ci, --no-input, --json) with zero network transmission. |
