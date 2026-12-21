/**
 * Shared JSDoc `@typedef` contracts for core cross-module data shapes in Harness Manager (`hm`).
 *
 * Modules can import types in JSDoc comments with zero runtime overhead:
 *   `@param {import('./types.js').HarnessItem} item`
 *   `@returns {import('./types.js').ArchEval}`
 */

export const TYPE_CONTRACT_VERSION = 1;

export const CORE_TYPE_NAMES = Object.freeze([
  'CommandAction',
  'RemoveAction',
  'LatestSource',
  'PlatformTarget',
  'HarnessCatalogEntry',
  'ArchStatus',
  'ArchEval',
  'HarnessDuplicate',
  'HarnessItem',
  'ScanHarnessesResult',
  'DesktopLaunchAction',
  'DesktopApp',
  'DesktopScanResult',
  'HarnessConfigSummary',
  'McpServerRecord',
  'McpGroup',
  'SkillCopyRecord',
  'SkillRecord',
  'LspRecord',
  'RuleRecord',
  'HookRecord',
  'StatuslineRecord',
  'EcosystemResult',
  'DoctorSeverity',
  'GuidanceBasis',
  'GuidanceProvenance',
  'DoctorDiagnostic',
  'DoctorSummary',
  'DoctorDiagnosticsResult',
  'HmUiConfig',
  'HmCustomDiscoverFeed',
  'HmDiscoverFeedsConfig',
  'HmDiscoverConfig',
  'HmConfig',
  'EffectiveUi',
  'TuiTabDef',
  'TuiState',
  'CliCommandSpec',
  'ParsedCliArgs',
  'CliContext',
  'ApiCallOptions',
  'ApiErrorDetail',
  'ApiSuccessEnvelope',
  'ApiErrorEnvelope',
  'ApiResult',
  'CliJsonValidationResult',
]);

/**
 * Executable command specification used for install, update, repair, doctor, and removal actions.
 * @typedef {Object} CommandAction
 * @property {string} label - Human-readable command label for display in CLI/TUI.
 * @property {string | null} cmd - Executable name/path, or `null` when manual action is required.
 * @property {string[]} args - Explicit argument vector passed with `shell: false`.
 * @property {string} [cwd] - Optional working directory for the action.
 * @property {boolean} [isRepair] - True when an update action performs a repair workflow.
 * @property {boolean} [isCheckOnly] - True when an architecture fix only checks upstream availability.
 * @property {string} [note] - Optional user-facing note explaining the action or limitation.
 */

/**
 * Discriminated removal descriptor returned by `buildRemoveAction()` and consumed by `removeInstallAction()`.
 * @typedef {{ type: 'npm-global', pkg: string, prefix: string | null, label: string }
 *   | { type: 'local-npm-dir', dir: string, pkg: string | null, verifiedWrapper: boolean, binDir: string, label: string }
 *   | { type: 'npm-local', dir: string, pkg: string, label: string }
 *   | { type: 'file', filePath: string, label: string }} RemoveAction
 */

/**
 * Upstream version resolution source for a harness.
 * @typedef {{ type: 'npm', pkg: string }
 *   | { type: 'github', repo: string }
 *   | { type: 'pypi', pkg: string }
 *   | { type: 'none' }} LatestSource
 */

/**
 * Canonical runtime environment target used to scope Discover catalog entries.
 * @typedef {'win32' | 'darwin' | 'linux' | 'wsl'} PlatformTarget
 */

/**
 * Curated catalog entry describing a known AI coding harness.
 * @typedef {Object} HarnessCatalogEntry
 * @property {string} id
 * @property {1 | 2} tier - Support tier: `1` (deep config/MCP/instruction/doctor support) or `2` (best-effort detection).
 * @property {string} name
 * @property {string} vendor
 * @property {string} category
 * @property {string[]} commands
 * @property {string[]} npmPackages
 * @property {string} [pypiPackage]
 * @property {string} [brewFormula]
 * @property {string} [brewCask]
 * @property {string} [wingetId]
 * @property {string} [scoopPackage]
 * @property {string | null} githubRepo
 * @property {string} homepage
 * @property {string} description
 * @property {LatestSource} latestSource
 * @property {CommandAction} [doctorAction]
 * @property {CommandAction} [repairAction]
 * @property {CommandAction} defaultInstall
 * @property {number} popularRank
 * @property {string | null} wslInstall
 * @property {PlatformTarget[] | null} [platforms]
 */

/**
 * Architecture compatibility classification returned by `evaluateArchMatch()`.
 * @typedef {'native' | 'emulated' | 'incompatible' | 'noarch' | 'unknown'} ArchStatus
 */

/**
 * Result of comparing a detected binary/runtime architecture against the host architecture.
 * @typedef {Object} ArchEval
 * @property {string | null} arch
 * @property {string} hostArch
 * @property {ArchStatus} status
 * @property {boolean} mismatch
 * @property {string} label
 */

/**
 * Secondary/shadowed installation record attached to a scanned harness.
 * @typedef {Object} HarnessDuplicate
 * @property {string} command
 * @property {string} path
 * @property {string} source
 * @property {string | null} [npmPackage]
 * @property {string | null} [packageDir]
 * @property {string | null} [version]
 * @property {boolean} [offPath]
 * @property {number} [sizeBytes]
 * @property {string} [reason]
 * @property {RemoveAction | null} [removeAction]
 */

/**
 * Runtime host-scan record for an AI coding harness.
 * Note: uninstalled harness records omit live-probe fields (`hostArch`, `archStatus`, `sizeBytes`, etc.).
 * @typedef {HarnessCatalogEntry & {
 *   installed: boolean,
 *   ignored?: boolean,
 *   pinnedVersion?: string | null,
 *   inPath?: boolean,
 *   shimOnly?: boolean,
 *   activePath?: string | null,
 *   activeDir?: string | null,
 *   activeCommand?: string | null,
 *   installedVersion?: string | null,
 *   latestVersion?: string | null,
 *   updateStatus?: string | null,
 *   binaryMtimeMs?: number | null,
 *   binarySizeBytes?: number | null,
 *   fromVersionCache?: boolean,
 *   needsLiveProbe?: boolean,
 *   cachedCheckedAt?: number,
 *   source?: string | null,
 *   packageManager?: string | null,
 *   packageName?: string | null,
 *   brewKind?: 'formula' | 'cask' | null,
 *   brewPrefix?: string | null,
 *   scoopScope?: 'user' | 'global' | null,
 *   localPackageManager?: 'npm' | 'pnpm' | 'yarn' | 'bun' | 'ambiguous' | null,
 *   localRegistrySpecValid?: boolean | null,
 *   voltaRootMismatch?: boolean,
 *   managerRootMismatch?: boolean,
 *   managedByApp?: string | null,
 *   npmPackage?: string | null,
 *   npmPrefix?: string | null,
 *   packageDir?: string | null,
 *   arch?: string | null,
 *   hostArch?: string,
 *   archStatus?: ArchStatus,
 *   archMismatch?: boolean,
 *   archLabel?: string,
 *   archNote?: string | null,
 *   sizeBytes?: number,
 *   health?: string,
 *   healthNote?: string | null,
 *   healthDetail?: string | null,
 *   staleLockPath?: string | null,
 *   duplicates?: HarnessDuplicate[],
 *   npmInstalls?: Array<Record<string, any>>,
 *   removeAction?: RemoveAction | null,
 *   addToPathAction?: { dir: string, label: string } | null,
 *   repairAction?: CommandAction | null,
 *   doctorAction?: CommandAction | null,
 *   updateAction?: CommandAction | null,
 *   fixArchAction?: CommandAction | null,
 *   desktopApps?: DesktopApp[],
 * }} HarnessItem
 */

/**
 * Result returned by `scanHostHarnesses()` and `scanHostHarnessesFast()`.
 * @typedef {Object} ScanHarnessesResult
 * @property {HarnessItem[]} harnesses
 * @property {Array<Record<string, any>>} artifacts
 */

/**
 * Launch descriptor for a detected companion desktop application supported by `launchDesktopApp()`.
 * @typedef {{ type: 'msix', aumid: string, label: string }
 *   | { type: 'exe', exePath: string, label: string }
 *   | { type: 'cmd', cmd: string, args: string[], label: string }} DesktopLaunchAction
 */

/**
 * Detected (or catalogued) companion AI desktop application.
 * @typedef {Object} DesktopApp
 * @property {string} id
 * @property {string} name
 * @property {string} vendor
 * @property {string} [category]
 * @property {string | null} [linkedHarness]
 * @property {string} [homepage]
 * @property {string | null} [docsUrl]
 * @property {string} [description]
 * @property {boolean} installed
 * @property {string | null} version
 * @property {string | null} source
 * @property {string | null} installPath
 * @property {string | null} arch
 * @property {string} hostArch
 * @property {ArchStatus} archStatus
 * @property {boolean} archMismatch
 * @property {string} archLabel
 * @property {string | null} [archNote]
 * @property {DesktopLaunchAction | null} launchAction
 * @property {boolean} [headless] True when only a companion server binary is installed (no GUI app).
 * @property {DesktopCompanionBinary[]} [companions]
 * @property {DesktopCliCompanion[]} [cliCompanions] Editor CLI commands (`code`, `zed`...) and whether PATH reaches them (#637).
 * @property {boolean} [fromRegistry] True for an app that only the Discover registry defines (#637).
 */

/**
 * CLI command that a desktop app bundles (#637).
 * @typedef {Object} DesktopCliCompanion
 * @property {string} id
 * @property {string} name
 * @property {'cli'} kind
 * @property {string} command
 * @property {'ok' | 'unwired' | 'missing'} status `unwired`: in the app bundle but not on PATH.
 * @property {boolean} onPath
 * @property {string | null} path
 * @property {string | null} bundledPath
 * @property {string | null} hint
 */

/**
 * Companion daemon detected next to a desktop app (for example `rex` / `rex-server` for Superlogical Rex).
 * @typedef {Object} DesktopCompanionBinary
 * @property {string} id
 * @property {string} name
 * @property {boolean} installed
 * @property {string | null} path
 * @property {string | null} version
 * @property {string | null} arch
 * @property {string} hostArch
 * @property {ArchStatus} archStatus
 * @property {boolean} archMismatch
 * @property {string} archLabel
 * @property {string | null} [archNote]
 * @property {string | null} [remediation]
 * @property {string[] | null} [remediationSteps]
 * @property {string | null} [docsUrl]
 * @property {string | null} [shadowedNativePath]
 */

/**
 * Result returned by `scanDesktopApps()`.
 * @typedef {Object} DesktopScanResult
 * @property {DesktopApp[]} apps
 * @property {DesktopApp[]} installed
 * @property {boolean} appxAvailable
 */

/**
 * Redacted harness configuration and auth-presence summary entry produced by `scanHarnessConfigsAndMcps()`.
 * @typedef {Object} HarnessConfigSummary
 * @property {string} id
 * @property {string} name
 * @property {boolean} configured
 * @property {boolean} hasAuth
 * @property {boolean} hasConfig
 * @property {string[]} files
 * @property {string | null} primaryPath
 * @property {boolean} primaryIsAuth
 * @property {Array<{ path: string, label: string, isAuth: boolean, exists: boolean, sizeBytes: number }>} configFiles
 */

/**
 * Single MCP server entry discovered in a harness config file.
 * @typedef {Object} McpServerRecord
 * @property {string} name
 * @property {string} source
 * @property {string} [harnessId]
 * @property {string} transport
 * @property {string | null} [command]
 * @property {string | null} [url]
 * @property {string} [target]
 * @property {string | null} [resolvedPath]
 * @property {string | null} [configPath]
 * @property {number} [sharedCount]
 * @property {boolean} [enabled]
 * @property {boolean} [disabled]
 * @property {boolean} [broken]
 * @property {boolean} [commandMissing]
 * @property {boolean} [urlMissing]
 * @property {boolean} [malformedCommand]
 * @property {boolean} [unparsedCommand]
 * @property {string} [status]
 * @property {string | null} [scope]
 * @property {string | null} [projectPath]
 */

/**
 * Cross-harness grouped MCP sync matrix entry produced by `groupMcpServers()`.
 * @typedef {Object} McpGroup
 * @property {string} canonicalName
 * @property {string} displayName
 * @property {string} transport
 * @property {string[]} transports
 * @property {string[]} harnesses
 * @property {string[]} missingHarnesses
 * @property {McpServerRecord[]} entries
 * @property {number} brokenCount
 * @property {boolean} transportMismatch
 * @property {boolean} hasIssues
 * @property {'ok' | 'broken' | 'mismatch' | 'disabled'} status
 */

/**
 * Individual on-disk copy record for a discovered agent skill.
 * @typedef {Object} SkillCopyRecord
 * @property {string} path
 * @property {string} realPath
 * @property {string} scope
 * @property {string | null} hash
 * @property {string | null} version
 * @property {boolean} [truncated]
 * @property {string} [installedVersion]
 * @property {string} [lockSource]
 * @property {string} [commit] Full commit SHA from a skill lockfile.
 * @property {string} [skillFolderHash]
 * @property {string} [sourceType]
 * @property {string} [updatedAt]
 */

/**
 * Discovered agent skill with deduplication, override, and provenance metadata.
 * @typedef {Object} SkillRecord
 * @property {{lines: number, bytes: number, tokens: number, capped: boolean, bloated: boolean, provenance: string} | null} [footprint]
 * @property {{id: string, name: string, kind: 'installed' | 'catalog', lines: number, bytes: number}[]} [alternatives]
 * @property {{id: string, selector: string, scope: string, path: string, footprint: NonNullable<SkillRecord['footprint']>, alternatives?: SkillRecord['alternatives'], keptLarge?: boolean}[]} [largeCopies]
 * @property {boolean} [keptLarge]
 * @property {string | null} [skillCategory]
 * @property {string} id
 * @property {string} name
 * @property {string} description
 * @property {string | null} version
 * @property {string | null} installedVersion
 * @property {string | null} lockSource
 * @property {string | null} author
 * @property {string | null} source
 * @property {string} path
 * @property {string[]} paths
 * @property {string} dir
 * @property {string[]} scopes
 * @property {string | null} contentHash
 * @property {SkillCopyRecord[]} copyHashes
 * @property {'unique' | 'identical' | 'override' | 'unverified'} duplicateStatus
 * @property {boolean} isIdenticalDuplicate
 * @property {boolean} isOverride
 * @property {boolean} symlinkShared
 * @property {number} physicalCopyCount
 * @property {boolean} versionMismatch
 * @property {string[]} copyVersions
 * @property {boolean} [truncated]
 * @property {string} [commit] Full commit SHA from a skill lockfile.
 * @property {string} [skillFolderHash]
 * @property {string} [sourceType]
 * @property {string} [updatedAt]
 */

/**
 * Discovered Language Server Protocol (LSP) binary or harness configuration entry.
 * @typedef {Object} LspRecord
 * @property {string} id
 * @property {string} name
 * @property {string} command
 * @property {string} language
 * @property {string} source
 * @property {boolean} inPath
 * @property {string | null} path
 * @property {string | null} configPath
 * @property {string | null} configKey
 * @property {boolean} broken
 * @property {boolean} workspaceRelative
 * @property {boolean} [unparsedCommand]
 * @property {string} status
 * @property {string[]} configuredIn
 * @property {string | null} [version]
 * @property {string} [npmPkg]
 * @property {string[]} [versionArgs]
 */

/**
 * Global or workspace agent rules/instructions file entry.
 * @typedef {Object} RuleRecord
 * @property {string} id
 * @property {string} fileName
 * @property {string} path
 * @property {string} harness
 * @property {string} harnessId
 * @property {'global' | 'workspace'} scope
 * @property {number} [sizeBytes]
 * @property {number} [lineCount]
 */

/**
 * Redacted harness hook, plugin, custom command, or agent config entry.
 * @typedef {Object} HookRecord
 * @property {string} id
 * @property {string} kind
 * @property {string} type
 * @property {string} harness
 * @property {string} name
 * @property {string | null} [event]
 * @property {string | null} [matcher]
 * @property {string} scope
 * @property {string} path
 * @property {string | null} command
 * @property {boolean} enabled
 * @property {boolean} broken
 * @property {string | null} issue
 * @property {number} [timeout] Hook timeout when the config sets one (Hermes).
 * @property {string[]} [paths] Config files that hold a copy of this hook.
 * @property {Array<{ path: string, scope: string, hash: string | null, truncated?: boolean }>} [copyHashes]
 * @property {'identical' | 'override' | 'unverified'} [duplicateStatus]
 * @property {number} [sameFileDuplicates] Identical copies of this hook inside its own config file (#635).
 * @property {string} [sameFileSignature] Hash of the duplicated hook definition, shared by its same-file copies.
 * @property {boolean} [truncated]
 */

/**
 * Secret-redacted statusline setting for one harness config file (#667).
 * @typedef {Object} StatuslineRecord
 * @property {string} id
 * @property {'statusline'} kind
 * @property {'claude' | 'codex' | 'gemini' | 'opencode' | 'hermes'} harness
 * @property {string} harnessLabel
 * @property {'Global' | 'Workspace'} scope
 * @property {string} path
 * @property {string} key Native setting, e.g. `statusLine`, `tui.status_line`, `ui.footer.items`.
 * @property {'command' | 'items' | 'toggle'} format
 * @property {boolean} configured
 * @property {string | null} command Redacted command (Claude Code only).
 * @property {string[] | null} items Native item ids.
 * @property {string[]} segments Canonical segments the setting shows.
 * @property {boolean} enabled
 * @property {boolean} managed True when the command is `hm statusline render`.
 * @property {boolean} broken
 * @property {string | null} issue
 * @property {string | null} scriptPath Resolved local script referenced by the command.
 * @property {{ value: string | null, server: string | null, tool: string | null } | null} provider Codex MCP status line provider.
 * @property {string} detail
 */

/**
 * Unified result returned by `scanEcosystem()` and `scanEcosystemAsync()`.
 * @typedef {Object} EcosystemResult
 * @property {HarnessConfigSummary[]} configs
 * @property {McpServerRecord[]} mcpServers
 * @property {McpGroup[]} mcpGroups
 * @property {SkillRecord[]} skills
 * @property {LspRecord[]} lsps
 * @property {RuleRecord[]} rules
 * @property {HookRecord[]} hooks
 * @property {StatuslineRecord[]} [statuslines]
 */

/**
 * Severity level for a Doctor diagnostic item.
 * @typedef {'error' | 'warn' | 'info'} DoctorSeverity
 */

/**
 * Provenance classification for a Doctor rule or Settings Advisor recommendation.
 * @typedef {'vendor-doc' | 'spec' | 'security-advisory' | 'hm-heuristic'} GuidanceBasis
 */

/**
 * Structured provenance metadata for a Doctor diagnostic or Settings Advisor recommendation.
 * @typedef {Object} GuidanceProvenance
 * @property {GuidanceBasis} basis
 * @property {string} source
 * @property {string} [url]
 * @property {string} verifiedAt
 */

/**
 * Individual diagnostic item produced by `runDoctorDiagnostics()`.
 * @typedef {Object} DoctorDiagnostic
 * @property {string} key
 * @property {string} kind
 * @property {DoctorSeverity} severity
 * @property {string} title
 * @property {string} [subtitle]
 * @property {string} detail
 * @property {GuidanceProvenance} [guidance]
 * @property {string | HarnessItem | null} [harness]
 * @property {string | null} [path]
 * @property {number} [sizeBytes]
 * @property {string[]} [actions]
 * @property {Record<string, any>} [configResult]
 * @property {Record<string, any>} [item]
 */

/**
 * Aggregate counts returned by `runDoctorDiagnostics()`.
 * @typedef {Object} DoctorSummary
 * @property {number} total
 * @property {number} errors
 * @property {number} warnings
 * @property {number} info
 * @property {number} configsChecked
 * @property {number} configsInvalid
 * @property {number} configsSkipped
 * @property {number} toolchainsReady
 * @property {number} toolchainsTotal
 * @property {number} deadPathDirs
 * @property {number} duplicatePathDirs
 * @property {number} unprobedPathDirs
 * @property {number} nativeDoctorTargets
 * @property {Record<string, number>} byKind
 */

/**
 * Full diagnostics payload returned by `runDoctorDiagnostics()`.
 * @typedef {Object} DoctorDiagnosticsResult
 * @property {DoctorDiagnostic[]} items
 * @property {DoctorSummary} summary
 * @property {Array<Record<string, any>>} configSyntax
 * @property {Record<string, any>} pathHygiene
 * @property {Array<Record<string, any>>} toolchains
 * @property {Record<string, any>} authPresence
 * @property {Array<Record<string, any>>} nativeDoctorTargets
 * @property {Record<string, any>} [nodeRuntime] - Node.js runtime report (manager, EOL, Active LTS) when the caller resolved one (#595).
 */

/**
 * One persisted, secret-redacted activity-log record (`<configDir>/activity.jsonl`).
 * @typedef {Object} ActivityEntry
 * @property {string} timestamp - ISO-8601 UTC timestamp.
 * @property {'cli' | 'tui'} source
 * @property {'install' | 'uninstall' | 'update' | 'self-update' | 'repair' | 'clean' | 'dedupe' | 'backup' | 'restore' | 'config' | 'wsl' | 'remote' | 'skills-sync' | 'dotfiles' | 'notice'} action
 * @property {string[]} targets - Redacted target ids (harness ids, config keys, snapshot ids).
 * @property {'ok' | 'warn' | 'info' | 'failed' | 'cancelled' | 'dry-run'} outcome
 * @property {number} durationMs
 * @property {string} summary - Short redacted single-line summary.
 * @property {string} [error] - Redacted error summary for failed actions.
 * @property {string} [command] - Redacted command line, when one is known.
 * @property {string} [ruleId] - Doctor rule/sub-rule identifier for recorded Doctor fixes (#923).
 * @property {string} [ruleVersion] - Doctor rule version active when the fix was applied (#923).
 * @property {string} [fixAction] - Deterministic Doctor fix action slug (#923).
 * @property {string} [targetPath] - Redacted target file/directory path modified by a Doctor fix (#923).
 * @property {string} [backupId] - Snapshot ID created before or by this operation, when present (#645, #923).
 * @property {boolean} [manualRollbackOnly] - Exclude this fix from automatic batch rollback.
 * @property {'receipt-only'} [restoreScope] - The backup stores a receipt for a non-file change.
 * @property {'String' | 'ExpandString'} [valueKind] - Windows User PATH Registry value kind.
 * @property {string} [beforeSha256] - SHA-256 hex digest of the target file before the fix (#923).
 * @property {string} [afterSha256] - SHA-256 hex digest of the target file after the fix (#923).
 * @property {string} [hmVersion] - Harness Manager version that applied the fix (#923).
 * @property {'verified-live' | 'verified-static' | 'verification-failed'} [verificationStatus] - Post-fix verification outcome (#1027).
 * @property {string} [verificationDetail] - Redacted post-fix verification detail (#1027).
 */

/**
 * One persisted, secret-redacted error-journal record (`<configDir>/errors.jsonl`, #675).
 * @typedef {Object} ErrorJournalEntry
 * @property {string} id - First 8 hex characters of the fingerprint.
 * @property {string} fingerprint - 16 hex characters: code + normalized message + top frames + subcommand.
 * @property {'exception' | 'rejection' | 'cli-failure' | 'tui-toast' | 'worker-crash' | 'installer' | 'remote-rpc'} kind
 * @property {'cli' | 'tui' | 'worker' | 'remote'} source
 * @property {string} code
 * @property {string} message - Redacted single-line message.
 * @property {string | null} subcommand
 * @property {string[]} stack - Redacted top stack frames with repo-relative paths.
 * @property {number} count
 * @property {string} firstSeen
 * @property {string} lastSeen
 * @property {string | null} appVersion
 * @property {string} platform
 * @property {'new' | 'uploaded' | 'dismissed'} state
 * @property {number | null} issueNumber
 * @property {string | null} issueUrl
 * @property {'open' | 'closed' | null} issueState
 * @property {string | null} issueStateReason
 * @property {string[]} issueLabels
 * @property {string | null} issueMilestone
 * @property {string | null} lastCheckedAt
 */

/**
 * Start-to-finish recorder that appends exactly one activity-log record.
 * @typedef {Object} ActivityTracker
 * @property {(patch: Record<string, unknown>) => ActivityTracker} set - Merge fields into the pending record.
 * @property {() => ActivityTracker} skip - Mark the action as read-only so nothing is recorded.
 * @property {string | null} outcome - Explicit outcome set so far, if any.
 * @property {(key: string) => unknown} get - Read one pending field (for example `error`).
 * @property {(defaults?: Record<string, unknown>) => { ok: boolean, written: boolean, reason?: string }} finish
 */

/**
 * Tri-state UI preference block stored inside `config.json`.
 * @typedef {Object} HmUiConfig
 * @property {boolean | null} showRamChip
 * @property {boolean | null} showDoctorChip
 * @property {boolean | null} showWslChip
 * @property {boolean | null} showThemeHint
 * @property {'split' | 'popup' | null} inspectorMode
 * @property {{ discover: boolean | null, doctor: boolean | null, ecosystem: boolean | null }} tabs
 */

/**
 * Persisted settings-advisor decision record for one recommendation id (`#894`).
 * @typedef {Object} AdvisorDecisionRecord
 * @property {'accepted' | 'kept' | 'dismissed'} decision
 * @property {string} decidedAt
 * @property {string} version
 */

/**
 * Custom discovery feed entry configured under `config.discover.feeds.custom`.
 * @typedef {Object} HmCustomDiscoverFeed
 * @property {string} id
 * @property {string} url
 * @property {boolean} enabled
 * @property {string} [label]
 * @property {string} [addedAt]
 */

/**
 * Discovery feed subscriptions persisted under `config.discover.feeds`.
 * @typedef {Object} HmDiscoverFeedsConfig
 * @property {boolean} essential
 * @property {boolean} for-you
 * @property {boolean} github-breakouts
 * @property {boolean} hackernews
 * @property {boolean} npm-brew-movers
 * @property {boolean} mcp-skills-registries
 * @property {boolean} lobsters
 * @property {boolean} trusted-orgs
 * @property {HmCustomDiscoverFeed[]} custom
 */

/**
 * Discover configuration block in `config.json`.
 * @typedef {Object} HmDiscoverConfig
 * @property {HmDiscoverFeedsConfig} feeds
 */

/**
 * Normalized Harness Manager configuration object (`config.json`).
 * @typedef {Object} HmConfig
 * @property {boolean} detectDesktopApps
 * @property {'auto' | 'nerd' | 'unicode' | 'ascii'} icons
 * @property {string} theme
 * @property {boolean} noColor
 * @property {boolean} oscProgress
 * @property {number | null} networkTimeout
 * @property {boolean} offlineMode
 * @property {boolean} useGithubToken
 * @property {string | null} knowledgeUrl
 * @property {string | null} registryUrl
 * @property {Record<string, string>} keybindings
 * @property {string | null} askAgent
 * @property {boolean} troubleshootAllowWrite
 * @property {number} discoverLimitPerCategory
 * @property {boolean} discoverCategoryBreakdown
 * @property {boolean} mouse
 * @property {'off' | 'auto' | 'on'} hover
 * @property {boolean} keepLatestOldBackup
 * @property {Record<string, string>} pinnedVersions
 * @property {string[]} ignoredHarnesses
 * @property {Record<string, { scopes: string[], canonicalVersion: string | null, pinnedAt?: string }>} pinnedSkillOverrides
 * @property {Record<string, string>} updateOverrides
 * @property {Array<Record<string, any>>} customHarnesses
 * @property {'simple' | 'full'} viewMode
 * @property {'comfortable' | 'compact'} density
 * @property {boolean} reducedMotion
 * @property {boolean} showWhatsNew
 * @property {boolean} bugReportEnabled
 * @property {boolean} remoteControlEnabled
 * @property {boolean} activityLogEnabled
 * @property {boolean} errorJournalEnabled
 * @property {boolean} telemetry
 * @property {boolean} autoSyncSkills
 * @property {boolean} autoSbom
 * @property {boolean} autoBackupEnabled
 * @property {number} autoBackupIntervalHours
 * @property {{ retention: { preOp: number, daily: number, weekly: number, manual: number }, maxStoreBytes: number, includeShellProfiles: boolean }} backup
 * @property {string | null} environmentId
 * @property {boolean} shareEnvironmentId
 * @property {boolean} shareSystemInfo
 * @property {string | null} lastSeenVersion
 * @property {Record<string, AdvisorDecisionRecord>} advisorDecisions
 * @property {string | null} advisorLastReviewedVersion
 * @property {string | null} advisorNoticeDismissedVersion
 * @property {string[]} advisorNoticeDismissedHarnesses
 * @property {string[]} advisorSeenHarnesses
 * @property {HmDiscoverConfig} discover
 * @property {HmUiConfig} ui
 */

/**
 * Resolved UI layout and tab visibility settings produced by `resolveEffectiveUi()`.
 * @typedef {Object} EffectiveUi
 * @property {'simple' | 'full'} viewMode
 * @property {'comfortable' | 'compact'} density
 * @property {boolean} reducedMotion
 * @property {boolean} showRamChip
 * @property {boolean} showDoctorChip
 * @property {boolean} showWslChip
 * @property {boolean} showThemeHint
 * @property {'split' | 'popup'} inspectorMode
 * @property {{ installed: boolean, discover: boolean, doctor: boolean, ecosystem: boolean }} tabs
 * @property {string[]} visibleTabIds
 * @property {boolean} asciiMode
 * @property {boolean} isCliViewOverride
 */

/**
 * Inspectable minimal Phase 1 anonymous feature usage payload (`hm telemetry preview`, #302).
 * @typedef {Object} TelemetryPayload
 * @property {number} schemaVersion
 * @property {string} os
 * @property {string} arch
 * @property {string} hmVersion
 * @property {number} nodeMajor
 * @property {Record<string, number>} command
 * @property {Record<string, number>} tuiTab
 */
/**
 * Top-level TUI tab definition.
 * @typedef {Object} TuiTabDef
 * @property {string} id
 * @property {string} label
 * @property {string} iconKey
 * @property {string} [num]
 * @property {boolean} [temp]
 */

/**
 * Mutable root state object for the interactive TUI (`createInitialTuiState()`).
 * @typedef {Object} TuiState
 * @property {number} tab
 * @property {number[]} selected
 * @property {Array<string | null>} selectedKey
 * @property {HmConfig} config
 * @property {Record<string, any>} sessionUiOverrides
 * @property {EffectiveUi} effectiveUi
 * @property {string | null} tempRevealedTab
 * @property {Record<string, any> | null} detailPopup
 * @property {Record<string, any> | null} welcomeModal
 * @property {Record<string, any> | null} advisorModal
 * @property {Record<string, any> | null} whatsNew
 * @property {boolean} loading
 * @property {boolean} busy
 * @property {number} spinIdx
 * @property {string} statusMessage
 * @property {HarnessItem[]} harnesses
 * @property {Array<Record<string, any>>} utilities
 * @property {Array<Record<string, any>>} artifacts
 * @property {{ available: boolean, distros: Array<Record<string, any>> }} wslInfo
 * @property {Map<string, any>} wslScans
 * @property {boolean} detectDesktopApps
 * @property {DesktopScanResult} desktopInfo
 * @property {Record<string, any> | null} processInfo
 * @property {EcosystemResult} ecosystem
 * @property {boolean} ecosystemGroupedMcp
 * @property {boolean} ecosystemHideUnconfigured
 * @property {string} ecosystemHarnessPivot
 * @property {DoctorDiagnosticsResult | null} doctorDiagnostics
 * @property {Array<Record<string, any>>} discoverCatalog
 * @property {Record<string, any> | null} latestRemoteRegistry
 * @property {number} catalogGen
 * @property {number} discoverLimit
 * @property {boolean} discoverCategoryBreakdown
 * @property {boolean} discoverHideInstalled
 * @property {string} discoverSubCategory
 * @property {string} discoverSkillCategory
 * @property {string} [discoverFeedFilter]
 * @property {Record<string, any>} [discoverFeedSnapshots]
 * @property {any} [discoverFeedScroll]
 * @property {number} [discoverFeedGen]
 * @property {any} [discoverFeedWipeMarker]
 * @property {AbortController | null} [_discoverFeedRefreshAc]
 * @property {{ installed: string, discover: string, doctor: string, ecosystem: string }} tabFilter
 * @property {{ installed: string, discover: string, doctor: string, ecosystem: string }} tabSort
 * @property {number} inspectorScroll
 * @property {Record<string, any> | null} notice
 * @property {Record<string, any> | null} toast
 * @property {Array<Record<string, any>>} noticeHistory
 * @property {Record<string, any> | null} noticesModal
 * @property {Set<string>} batchSelected
 * @property {{ mode: string, setting: string }} iconInfo
 * @property {boolean} mouseEnabled
 * @property {string} filter
 * @property {boolean} filtering
 * @property {Record<string, any> | null} modal
 * @property {Record<string, any> | null} textModal
 * @property {Record<string, any> | null} diffModal
 * @property {Record<string, any> | null} themeModal
 * @property {Record<string, any> | null} settingsModal
 * @property {Record<string, any> | null} paletteModal
 * @property {boolean} psModal
 * @property {string} appVersion
 * @property {Record<string, any> | null} selfUpdate
 * @property {Record<string, any> | null} confirm
 * @property {Record<string, any> | null} picker
 * @property {Record<string, any> | null} actionMenu
 * @property {boolean} showHelp
 */

/**
 * CLI command specification entry in `COMMAND_SPECS`.
 * @typedef {Object} CliCommandSpec
 * @property {string} name
 * @property {string[]} aliases
 * @property {'Core' | 'Maintenance' | 'Ecosystem' | 'Config & Tools'} [group]
 * @property {string} summary
 * @property {string} usage
 * @property {string[]} allowedFlags
 * @property {string[]} [subactions]
 * @property {number} [maxPositionals] Reject positional arguments beyond this count with exit 2 (`UNEXPECTED_ARG`).
 * @property {string[]} examples
 */

/**
 * Result returned by `parseCliArgs()`.
 * @typedef {Object} ParsedCliArgs
 * @property {string[]} rawArgs
 * @property {Set<string>} flags
 * @property {string[]} nonFlags
 * @property {string | null} cmd
 * @property {string[]} positional
 * @property {string | null} cliThemeOverride
 * @property {string | null} cliLimitOverride
 * @property {string | null} cliDiffTarget
 * @property {string | null} cliShow
 * @property {string | null} cliCategoryOverride
 * @property {string | null} [cliSourceDir]
 * @property {string | null} [cliDir]
 * @property {string | null} [cliEmitScript]
 * @property {string | null} [cliReproBundle]
 * @property {string | null} [cliGroup]
 * @property {string | null} [cliFromSnapshot]
 * @property {string | null} [cliPassphraseFile]
 * @property {string | null} [cliKeyFile]
 * @property {string | null} [cliRecoveryKeyFile]
 * @property {string | null} [cliRclonePath]
 * @property {string | null} [cliGraceDays]
 * @property {string | null} [cliMachine]
 * @property {string | null} [cliSnapshot]
 * @property {string | null} [cliProfile]
 * @property {string | null} [cliOnly]
 * @property {string | null} [cliExclude]
 * @property {string | null} [cliFromHost]
 * @property {string | null} [cliHost]
 * @property {string | null} [cliStrategy]
 * @property {'simple' | 'full' | null} cliViewModeOverride
 * @property {'ascii' | 'nerd' | 'unicode' | null} cliIconOverride
 * @property {boolean | null} cliMouseOverride
 * @property {string | null} cliArgError
 */

/**
 * Execution context passed to CLI subcommand handlers (`createCliContext()`).
 * @typedef {Object} CliContext
 * @property {string[]} rawArgs
 * @property {Set<string>} flags
 * @property {string | null} cmd
 * @property {string[]} positional
 * @property {boolean} jsonMode
 * @property {boolean} [plainMode]
 * @property {boolean} [quietMode]
 * @property {boolean} [verboseMode]
 * @property {boolean} debugMode
 * @property {boolean} noPager
 * @property {boolean} noColor
 * @property {boolean} forceColor
 * @property {boolean} asciiMode
 * @property {boolean} simpleMode
 * @property {boolean} fullMode
 * @property {string | null} cliThemeOverride
 * @property {string | null} cliLimitOverride
 * @property {string | null} cliDiffTarget
 * @property {string | null} cliShow
 * @property {string | null} cliCategoryOverride
 * @property {string | null} [cliNote]
 * @property {string | null} [cliScope]
 * @property {string | null} [cliSourceDir]
 * @property {string | null} [cliDir]
 * @property {string | null} [cliEmitScript]
 * @property {string | null} [cliReproBundle]
 * @property {string | null} [cliGroup]
 * @property {string | null} [cliFromSnapshot]
 * @property {string | null} [cliPassphraseFile]
 * @property {string | null} [cliKeyFile]
 * @property {string | null} [cliRecoveryKeyFile]
 * @property {string | null} [cliRclonePath]
 * @property {string | null} [cliGraceDays]
 * @property {string | null} [cliMachine]
 * @property {string | null} [cliSnapshot]
 * @property {string | null} [cliOutPath]
 * @property {string | null} [cliSavePath]
 * @property {string | null} [cliProfile]
 * @property {string | null} [cliOnly]
 * @property {string | null} [cliExclude]
 * @property {string | null} [cliFromHost]
 * @property {string | null} [cliHost]
 * @property {string | null} [cliStrategy]
 * @property {'simple' | 'full' | null} cliViewModeOverride
 * @property {'ascii' | 'nerd' | 'unicode' | null} cliIconOverride
 * @property {boolean | null} cliMouseOverride
 * @property {AbortSignal | null} [signal]
 * @property {string} appVersion
 * @property {(message: string, details?: unknown) => void} debugLog
 * @property {Record<string, any>} c
 */

/**
 * Base options accepted by every async programmatic ESM API function.
 * @typedef {Object} ApiCallOptions
 * @property {AbortSignal | null} [signal] - Optional AbortSignal to cancel the operation.
 * @property {number} [timeoutMs] - Optional positive timeout in milliseconds.
 */

/**
 * Structured error payload returned inside programmatic API error envelopes.
 * @typedef {Object} ApiErrorDetail
 * @property {string} code - Stable machine-readable error code (e.g. `'ABORTED'`, `'TIMEOUT'`, `'INVALID_ARGUMENT'`).
 * @property {string} message - Human-readable error message.
 * @property {Record<string, any>} [details] - Optional structured recovery details (e.g. a partial restore's `restored`, `failedPath`, `preRestoreSnapshotId`).
 */

/**
 * Success envelope returned by programmatic ESM API calls.
 * @template T
 * @typedef {Object} ApiSuccessEnvelope
 * @property {true} ok
 * @property {number} schemaVersion
 * @property {T} data
 */

/**
 * Error envelope returned by programmatic ESM API calls.
 * @typedef {Object} ApiErrorEnvelope
 * @property {false} ok
 * @property {number} schemaVersion
 * @property {ApiErrorDetail} error
 */

/**
 * Uniform discriminated result envelope returned by programmatic ESM API functions.
 * @template T
 * @typedef {ApiSuccessEnvelope<T> | ApiErrorEnvelope} ApiResult
 */

/**
 * Validation result returned by `validateCliJsonPayload()`.
 * @typedef {Object} CliJsonValidationResult
 * @property {boolean} ok
 * @property {string} command
 * @property {number} schemaVersion
 * @property {string[]} errors
 */
