/**
 * Shared JSDoc `@typedef` contracts for core cross-module data shapes in Harness Manager (`hm`).
 *
 * Modules can import types in JSDoc comments with zero runtime overhead:
 *   `@param {import('./types.js').HarnessItem} item`
 *   `@returns {import('./types.js').ArchEval}`
 */
export declare const TYPE_CONTRACT_VERSION = 1;
export declare const CORE_TYPE_NAMES: readonly string[];
export type CommandAction = {
    /**
     * - Human-readable command label for display in CLI/TUI.
     */
    label: string;
    /**
     * - Executable name/path, or `null` when manual action is required.
     */
    cmd: string | null;
    /**
     * - Explicit argument vector passed with `shell: false`.
     */
    args: string[];
    /**
     * - Optional working directory for the action.
     */
    cwd?: string;
    /**
     * - True when an update action performs a repair workflow.
     */
    isRepair?: boolean;
    /**
     * - True when an architecture fix only checks upstream availability.
     */
    isCheckOnly?: boolean;
    /**
     * - Optional user-facing note explaining the action or limitation.
     */
    note?: string;
};
export type RemoveAction = {
    type: 'npm-global';
    pkg: string;
    prefix: string | null;
    label: string;
} | {
    type: 'local-npm-dir';
    dir: string;
    pkg: string | null;
    verifiedWrapper: boolean;
    binDir: string;
    label: string;
} | {
    type: 'npm-local';
    dir: string;
    pkg: string;
    label: string;
} | {
    type: 'file';
    filePath: string;
    label: string;
};
export type LatestSource = {
    type: 'npm';
    pkg: string;
} | {
    type: 'github';
    repo: string;
} | {
    type: 'pypi';
    pkg: string;
} | {
    type: 'none';
};
export type PlatformTarget = 'win32' | 'darwin' | 'linux' | 'wsl';
export type HarnessCatalogEntry = {
    id: string;
    /**
     * - Support tier: `1` (deep config/MCP/instruction/doctor support) or `2` (best-effort detection).
     */
    tier: 1 | 2;
    name: string;
    vendor: string;
    category: string;
    commands: string[];
    npmPackages: string[];
    pypiPackage?: string;
    brewFormula?: string;
    brewCask?: string;
    wingetId?: string;
    scoopPackage?: string;
    githubRepo: string | null;
    homepage: string;
    description: string;
    latestSource: LatestSource;
    doctorAction?: CommandAction;
    repairAction?: CommandAction;
    defaultInstall: CommandAction;
    popularRank: number;
    wslInstall: string | null;
    platforms?: PlatformTarget[] | null;
};
export type ArchStatus = 'native' | 'emulated' | 'incompatible' | 'noarch' | 'unknown';
export type ArchEval = {
    arch: string | null;
    hostArch: string;
    status: ArchStatus;
    mismatch: boolean;
    label: string;
};
export type HarnessDuplicate = {
    command: string;
    path: string;
    source: string;
    npmPackage?: string | null;
    packageDir?: string | null;
    version?: string | null;
    offPath?: boolean;
    sizeBytes?: number;
    reason?: string;
    removeAction?: RemoveAction | null;
};
export type HarnessItem = HarnessCatalogEntry & {
    installed: boolean;
    ignored?: boolean;
    pinnedVersion?: string | null;
    inPath?: boolean;
    shimOnly?: boolean;
    activePath?: string | null;
    activeDir?: string | null;
    activeCommand?: string | null;
    installedVersion?: string | null;
    latestVersion?: string | null;
    updateStatus?: string | null;
    binaryMtimeMs?: number | null;
    binarySizeBytes?: number | null;
    fromVersionCache?: boolean;
    needsLiveProbe?: boolean;
    cachedCheckedAt?: number;
    source?: string | null;
    packageManager?: string | null;
    packageName?: string | null;
    brewKind?: 'formula' | 'cask' | null;
    brewPrefix?: string | null;
    scoopScope?: 'user' | 'global' | null;
    localPackageManager?: 'npm' | 'pnpm' | 'yarn' | 'bun' | 'ambiguous' | null;
    localRegistrySpecValid?: boolean | null;
    voltaRootMismatch?: boolean;
    managerRootMismatch?: boolean;
    managedByApp?: string | null;
    npmPackage?: string | null;
    npmPrefix?: string | null;
    packageDir?: string | null;
    arch?: string | null;
    hostArch?: string;
    archStatus?: ArchStatus;
    archMismatch?: boolean;
    archLabel?: string;
    archNote?: string | null;
    sizeBytes?: number;
    health?: string;
    healthNote?: string | null;
    healthDetail?: string | null;
    staleLockPath?: string | null;
    duplicates?: HarnessDuplicate[];
    npmInstalls?: Array<Record<string, any>>;
    removeAction?: RemoveAction | null;
    addToPathAction?: {
        dir: string;
        label: string;
    } | null;
    repairAction?: CommandAction | null;
    doctorAction?: CommandAction | null;
    updateAction?: CommandAction | null;
    fixArchAction?: CommandAction | null;
    desktopApps?: DesktopApp[];
};
export type ScanHarnessesResult = {
    harnesses: HarnessItem[];
    artifacts: Array<Record<string, any>>;
};
export type DesktopLaunchAction = {
    type: 'msix';
    aumid: string;
    label: string;
} | {
    type: 'exe';
    exePath: string;
    label: string;
} | {
    type: 'cmd';
    cmd: string;
    args: string[];
    label: string;
};
export type DesktopApp = {
    id: string;
    name: string;
    vendor: string;
    category?: string;
    linkedHarness?: string | null;
    homepage?: string;
    docsUrl?: string | null;
    description?: string;
    installed: boolean;
    version: string | null;
    source: string | null;
    installPath: string | null;
    arch: string | null;
    hostArch: string;
    archStatus: ArchStatus;
    archMismatch: boolean;
    archLabel: string;
    archNote?: string | null;
    launchAction: DesktopLaunchAction | null;
    /**
     * True when only a companion server binary is installed (no GUI app).
     */
    headless?: boolean;
    companions?: DesktopCompanionBinary[];
    /**
     * Editor CLI commands (`code`, `zed`...) and whether PATH reaches them (#637).
     */
    cliCompanions?: DesktopCliCompanion[];
    /**
     * True for an app that only the Discover registry defines (#637).
     */
    fromRegistry?: boolean;
};
export type DesktopCliCompanion = {
    id: string;
    name: string;
    kind: 'cli';
    command: string;
    /**
     * `unwired`: in the app bundle but not on PATH.
     */
    status: 'ok' | 'unwired' | 'missing';
    onPath: boolean;
    path: string | null;
    bundledPath: string | null;
    hint: string | null;
};
export type DesktopCompanionBinary = {
    id: string;
    name: string;
    installed: boolean;
    path: string | null;
    version: string | null;
    arch: string | null;
    hostArch: string;
    archStatus: ArchStatus;
    archMismatch: boolean;
    archLabel: string;
    archNote?: string | null;
    remediation?: string | null;
    remediationSteps?: string[] | null;
    docsUrl?: string | null;
    shadowedNativePath?: string | null;
};
export type DesktopScanResult = {
    apps: DesktopApp[];
    installed: DesktopApp[];
    appxAvailable: boolean;
};
export type HarnessConfigSummary = {
    id: string;
    name: string;
    configured: boolean;
    hasAuth: boolean;
    hasConfig: boolean;
    files: string[];
    primaryPath: string | null;
    primaryIsAuth: boolean;
    configFiles: Array<{
        path: string;
        label: string;
        isAuth: boolean;
        exists: boolean;
        sizeBytes: number;
    }>;
};
export type McpServerRecord = {
    name: string;
    source: string;
    harnessId?: string;
    transport: string;
    command?: string | null;
    url?: string | null;
    target?: string;
    resolvedPath?: string | null;
    configPath?: string | null;
    sharedCount?: number;
    enabled?: boolean;
    disabled?: boolean;
    broken?: boolean;
    commandMissing?: boolean;
    urlMissing?: boolean;
    malformedCommand?: boolean;
    unparsedCommand?: boolean;
    status?: string;
    scope?: string | null;
    projectPath?: string | null;
};
export type McpGroup = {
    canonicalName: string;
    displayName: string;
    transport: string;
    transports: string[];
    harnesses: string[];
    missingHarnesses: string[];
    entries: McpServerRecord[];
    brokenCount: number;
    transportMismatch: boolean;
    hasIssues: boolean;
    status: 'ok' | 'broken' | 'mismatch' | 'disabled';
};
export type SkillCopyRecord = {
    path: string;
    realPath: string;
    scope: string;
    hash: string | null;
    version: string | null;
    truncated?: boolean;
    installedVersion?: string;
    lockSource?: string;
    /**
     * Full commit SHA from a skill lockfile.
     */
    commit?: string;
    skillFolderHash?: string;
    sourceType?: string;
    updatedAt?: string;
};
export type SkillRecord = {
    footprint?: {
        lines: number;
        bytes: number;
        tokens: number;
        capped: boolean;
        bloated: boolean;
        provenance: string;
    } | null;
    alternatives?: {
        id: string;
        name: string;
        kind: 'installed' | 'catalog';
        lines: number;
        bytes: number;
    }[];
    largeCopies?: {
        id: string;
        selector: string;
        scope: string;
        path: string;
        footprint: NonNullable<SkillRecord['footprint']>;
        alternatives?: SkillRecord['alternatives'];
        keptLarge?: boolean;
    }[];
    keptLarge?: boolean;
    skillCategory?: string | null;
    id: string;
    name: string;
    description: string;
    version: string | null;
    installedVersion: string | null;
    lockSource: string | null;
    author: string | null;
    source: string | null;
    path: string;
    paths: string[];
    dir: string;
    scopes: string[];
    contentHash: string | null;
    copyHashes: SkillCopyRecord[];
    duplicateStatus: 'unique' | 'identical' | 'override' | 'unverified';
    isIdenticalDuplicate: boolean;
    isOverride: boolean;
    symlinkShared: boolean;
    physicalCopyCount: number;
    versionMismatch: boolean;
    copyVersions: string[];
    truncated?: boolean;
    /**
     * Full commit SHA from a skill lockfile.
     */
    commit?: string;
    skillFolderHash?: string;
    sourceType?: string;
    updatedAt?: string;
};
export type LspRecord = {
    id: string;
    name: string;
    command: string;
    language: string;
    source: string;
    inPath: boolean;
    path: string | null;
    configPath: string | null;
    configKey: string | null;
    broken: boolean;
    workspaceRelative: boolean;
    unparsedCommand?: boolean;
    status: string;
    configuredIn: string[];
    version?: string | null;
    npmPkg?: string;
    versionArgs?: string[];
};
export type RuleRecord = {
    id: string;
    fileName: string;
    path: string;
    harness: string;
    harnessId: string;
    scope: 'global' | 'workspace';
    sizeBytes?: number;
    lineCount?: number;
};
export type HookRecord = {
    id: string;
    kind: string;
    type: string;
    harness: string;
    name: string;
    event?: string | null;
    matcher?: string | null;
    scope: string;
    path: string;
    command: string | null;
    enabled: boolean;
    broken: boolean;
    issue: string | null;
    /**
     * Hook timeout when the config sets one (Hermes).
     */
    timeout?: number;
    /**
     * Config files that hold a copy of this hook.
     */
    paths?: string[];
    copyHashes?: Array<{
        path: string;
        scope: string;
        hash: string | null;
        truncated?: boolean;
    }>;
    duplicateStatus?: 'identical' | 'override' | 'unverified';
    /**
     * Identical copies of this hook inside its own config file (#635).
     */
    sameFileDuplicates?: number;
    /**
     * Hash of the duplicated hook definition, shared by its same-file copies.
     */
    sameFileSignature?: string;
    truncated?: boolean;
};
export type StatuslineRecord = {
    id: string;
    kind: 'statusline';
    harness: 'claude' | 'codex' | 'gemini' | 'opencode' | 'hermes';
    harnessLabel: string;
    scope: 'Global' | 'Workspace';
    path: string;
    /**
     * Native setting, e.g. `statusLine`, `tui.status_line`, `ui.footer.items`.
     */
    key: string;
    format: 'command' | 'items' | 'toggle';
    configured: boolean;
    /**
     * Redacted command (Claude Code only).
     */
    command: string | null;
    /**
     * Native item ids.
     */
    items: string[] | null;
    /**
     * Canonical segments the setting shows.
     */
    segments: string[];
    enabled: boolean;
    /**
     * True when the command is `hm statusline render`.
     */
    managed: boolean;
    broken: boolean;
    issue: string | null;
    /**
     * Resolved local script referenced by the command.
     */
    scriptPath: string | null;
    /**
     * Codex MCP status line provider.
     */
    provider: {
        value: string | null;
        server: string | null;
        tool: string | null;
    } | null;
    detail: string;
};
export type EcosystemResult = {
    configs: HarnessConfigSummary[];
    mcpServers: McpServerRecord[];
    mcpGroups: McpGroup[];
    skills: SkillRecord[];
    lsps: LspRecord[];
    rules: RuleRecord[];
    hooks: HookRecord[];
    statuslines?: StatuslineRecord[];
};
export type DoctorSeverity = 'error' | 'warn' | 'info';
export type GuidanceBasis = 'vendor-doc' | 'spec' | 'security-advisory' | 'hm-heuristic';
export type GuidanceProvenance = {
    basis: GuidanceBasis;
    source: string;
    url?: string;
    verifiedAt: string;
};
export type DoctorDiagnostic = {
    key: string;
    kind: string;
    severity: DoctorSeverity;
    title: string;
    subtitle?: string;
    detail: string;
    guidance?: GuidanceProvenance;
    harness?: string | HarnessItem | null;
    path?: string | null;
    sizeBytes?: number;
    actions?: string[];
    configResult?: Record<string, any>;
    item?: Record<string, any>;
};
export type DoctorSummary = {
    total: number;
    errors: number;
    warnings: number;
    info: number;
    configsChecked: number;
    configsInvalid: number;
    configsSkipped: number;
    toolchainsReady: number;
    toolchainsTotal: number;
    deadPathDirs: number;
    duplicatePathDirs: number;
    unprobedPathDirs: number;
    nativeDoctorTargets: number;
    byKind: Record<string, number>;
};
export type DoctorDiagnosticsResult = {
    items: DoctorDiagnostic[];
    summary: DoctorSummary;
    configSyntax: Array<Record<string, any>>;
    pathHygiene: Record<string, any>;
    toolchains: Array<Record<string, any>>;
    authPresence: Record<string, any>;
    nativeDoctorTargets: Array<Record<string, any>>;
    /**
     * - Node.js runtime report (manager, EOL, Active LTS) when the caller resolved one (#595).
     */
    nodeRuntime?: Record<string, any>;
};
export type ActivityEntry = {
    /**
     * - ISO-8601 UTC timestamp.
     */
    timestamp: string;
    source: 'cli' | 'tui';
    action: 'install' | 'uninstall' | 'update' | 'self-update' | 'repair' | 'clean' | 'dedupe' | 'backup' | 'restore' | 'config' | 'wsl' | 'remote' | 'skills-sync' | 'dotfiles' | 'notice';
    /**
     * - Redacted target ids (harness ids, config keys, snapshot ids).
     */
    targets: string[];
    outcome: 'ok' | 'warn' | 'info' | 'failed' | 'cancelled' | 'dry-run';
    durationMs: number;
    /**
     * - Short redacted single-line summary.
     */
    summary: string;
    /**
     * - Redacted error summary for failed actions.
     */
    error?: string;
    /**
     * - Redacted command line, when one is known.
     */
    command?: string;
    /**
     * - Doctor rule/sub-rule identifier for recorded Doctor fixes (#923).
     */
    ruleId?: string;
    /**
     * - Doctor rule version active when the fix was applied (#923).
     */
    ruleVersion?: string;
    /**
     * - Deterministic Doctor fix action slug (#923).
     */
    fixAction?: string;
    /**
     * - Redacted target file/directory path modified by a Doctor fix (#923).
     */
    targetPath?: string;
    /**
     * - Snapshot ID created before or by this operation, when present (#645, #923).
     */
    backupId?: string;
    /**
     * - Exclude this fix from automatic batch rollback.
     */
    manualRollbackOnly?: boolean;
    /**
     * - The backup stores a receipt for a non-file change.
     */
    restoreScope?: 'receipt-only';
    /**
     * - Windows User PATH Registry value kind.
     */
    valueKind?: 'String' | 'ExpandString';
    /**
     * - SHA-256 hex digest of the target file before the fix (#923).
     */
    beforeSha256?: string;
    /**
     * - SHA-256 hex digest of the target file after the fix (#923).
     */
    afterSha256?: string;
    /**
     * - Harness Manager version that applied the fix (#923).
     */
    hmVersion?: string;
    /**
     * - Post-fix verification outcome (#1027).
     */
    verificationStatus?: 'verified-live' | 'verified-static' | 'verification-failed';
    /**
     * - Redacted post-fix verification detail (#1027).
     */
    verificationDetail?: string;
};
export type ErrorJournalEntry = {
    /**
     * - First 8 hex characters of the fingerprint.
     */
    id: string;
    /**
     * - 16 hex characters: code + normalized message + top frames + subcommand.
     */
    fingerprint: string;
    kind: 'exception' | 'rejection' | 'cli-failure' | 'tui-toast' | 'worker-crash' | 'installer' | 'remote-rpc';
    source: 'cli' | 'tui' | 'worker' | 'remote';
    code: string;
    /**
     * - Redacted single-line message.
     */
    message: string;
    subcommand: string | null;
    /**
     * - Redacted top stack frames with repo-relative paths.
     */
    stack: string[];
    count: number;
    firstSeen: string;
    lastSeen: string;
    appVersion: string | null;
    platform: string;
    state: 'new' | 'uploaded' | 'dismissed';
    issueNumber: number | null;
    issueUrl: string | null;
    issueState: 'open' | 'closed' | null;
    issueStateReason: string | null;
    issueLabels: string[];
    issueMilestone: string | null;
    lastCheckedAt: string | null;
};
export type ActivityTracker = {
    /**
     * - Merge fields into the pending record.
     */
    set: (patch: Record<string, unknown>) => ActivityTracker;
    /**
     * - Mark the action as read-only so nothing is recorded.
     */
    skip: () => ActivityTracker;
    /**
     * - Explicit outcome set so far, if any.
     */
    outcome: string | null;
    /**
     * - Read one pending field (for example `error`).
     */
    get: (key: string) => unknown;
    finish: (defaults?: Record<string, unknown>) => {
        ok: boolean;
        written: boolean;
        reason?: string;
    };
};
export type HmUiConfig = {
    showRamChip: boolean | null;
    showDoctorChip: boolean | null;
    showWslChip: boolean | null;
    showThemeHint: boolean | null;
    inspectorMode: 'split' | 'popup' | null;
    tabs: {
        discover: boolean | null;
        doctor: boolean | null;
        ecosystem: boolean | null;
    };
};
export type AdvisorDecisionRecord = {
    decision: 'accepted' | 'kept' | 'dismissed';
    decidedAt: string;
    version: string;
};
export type HmCustomDiscoverFeed = {
    id: string;
    url: string;
    enabled: boolean;
    label?: string;
    addedAt?: string;
};
export type HmDiscoverFeedsConfig = {
    essential: boolean;
    "for-you": boolean;
    "github-breakouts": boolean;
    hackernews: boolean;
    "npm-brew-movers": boolean;
    "mcp-skills-registries": boolean;
    lobsters: boolean;
    "trusted-orgs": boolean;
    custom: HmCustomDiscoverFeed[];
};
export type HmDiscoverConfig = {
    feeds: HmDiscoverFeedsConfig;
};
export type HmConfig = {
    detectDesktopApps: boolean;
    icons: 'auto' | 'nerd' | 'unicode' | 'ascii';
    theme: string;
    noColor: boolean;
    oscProgress: boolean;
    networkTimeout: number | null;
    offlineMode: boolean;
    useGithubToken: boolean;
    knowledgeUrl: string | null;
    registryUrl: string | null;
    keybindings: Record<string, string>;
    askAgent: string | null;
    troubleshootAllowWrite: boolean;
    discoverLimitPerCategory: number;
    discoverCategoryBreakdown: boolean;
    mouse: boolean;
    hover: 'off' | 'auto' | 'on';
    keepLatestOldBackup: boolean;
    pinnedVersions: Record<string, string>;
    ignoredHarnesses: string[];
    pinnedSkillOverrides: Record<string, {
        scopes: string[];
        canonicalVersion: string | null;
        pinnedAt?: string;
    }>;
    updateOverrides: Record<string, string>;
    customHarnesses: Array<Record<string, any>>;
    viewMode: 'simple' | 'full';
    density: 'comfortable' | 'compact';
    reducedMotion: boolean;
    showWhatsNew: boolean;
    bugReportEnabled: boolean;
    remoteControlEnabled: boolean;
    activityLogEnabled: boolean;
    errorJournalEnabled: boolean;
    telemetry: boolean;
    autoSyncSkills: boolean;
    autoSbom: boolean;
    autoBackupEnabled: boolean;
    autoBackupIntervalHours: number;
    backup: {
        retention: {
            preOp: number;
            daily: number;
            weekly: number;
            manual: number;
        };
        maxStoreBytes: number;
        includeShellProfiles: boolean;
    };
    environmentId: string | null;
    shareEnvironmentId: boolean;
    shareSystemInfo: boolean;
    lastSeenVersion: string | null;
    advisorDecisions: Record<string, AdvisorDecisionRecord>;
    advisorLastReviewedVersion: string | null;
    advisorNoticeDismissedVersion: string | null;
    advisorNoticeDismissedHarnesses: string[];
    advisorSeenHarnesses: string[];
    discover: HmDiscoverConfig;
    ui: HmUiConfig;
};
export type EffectiveUi = {
    viewMode: 'simple' | 'full';
    density: 'comfortable' | 'compact';
    reducedMotion: boolean;
    showRamChip: boolean;
    showDoctorChip: boolean;
    showWslChip: boolean;
    showThemeHint: boolean;
    inspectorMode: 'split' | 'popup';
    tabs: {
        installed: boolean;
        discover: boolean;
        doctor: boolean;
        ecosystem: boolean;
    };
    visibleTabIds: string[];
    asciiMode: boolean;
    isCliViewOverride: boolean;
};
export type TelemetryPayload = {
    schemaVersion: number;
    os: string;
    arch: string;
    hmVersion: string;
    nodeMajor: number;
    command: Record<string, number>;
    tuiTab: Record<string, number>;
};
export type TuiTabDef = {
    id: string;
    label: string;
    iconKey: string;
    num?: string;
    temp?: boolean;
};
export type TuiState = {
    tab: number;
    selected: number[];
    selectedKey: Array<string | null>;
    config: HmConfig;
    sessionUiOverrides: Record<string, any>;
    effectiveUi: EffectiveUi;
    tempRevealedTab: string | null;
    detailPopup: Record<string, any> | null;
    welcomeModal: Record<string, any> | null;
    advisorModal: Record<string, any> | null;
    whatsNew: Record<string, any> | null;
    loading: boolean;
    busy: boolean;
    spinIdx: number;
    statusMessage: string;
    harnesses: HarnessItem[];
    utilities: Array<Record<string, any>>;
    artifacts: Array<Record<string, any>>;
    wslInfo: {
        available: boolean;
        distros: Array<Record<string, any>>;
    };
    wslScans: Map<string, any>;
    detectDesktopApps: boolean;
    desktopInfo: DesktopScanResult;
    processInfo: Record<string, any> | null;
    ecosystem: EcosystemResult;
    ecosystemGroupedMcp: boolean;
    ecosystemHideUnconfigured: boolean;
    ecosystemHarnessPivot: string;
    doctorDiagnostics: DoctorDiagnosticsResult | null;
    discoverCatalog: Array<Record<string, any>>;
    latestRemoteRegistry: Record<string, any> | null;
    catalogGen: number;
    discoverLimit: number;
    discoverCategoryBreakdown: boolean;
    discoverHideInstalled: boolean;
    discoverSubCategory: string;
    discoverSkillCategory: string;
    discoverFeedFilter?: string;
    discoverFeedSnapshots?: Record<string, any>;
    discoverFeedScroll?: any;
    discoverFeedGen?: number;
    discoverFeedWipeMarker?: any;
    _discoverFeedRefreshAc?: AbortController | null;
    tabFilter: {
        installed: string;
        discover: string;
        doctor: string;
        ecosystem: string;
    };
    tabSort: {
        installed: string;
        discover: string;
        doctor: string;
        ecosystem: string;
    };
    inspectorScroll: number;
    notice: Record<string, any> | null;
    toast: Record<string, any> | null;
    noticeHistory: Array<Record<string, any>>;
    noticesModal: Record<string, any> | null;
    batchSelected: Set<string>;
    iconInfo: {
        mode: string;
        setting: string;
    };
    mouseEnabled: boolean;
    filter: string;
    filtering: boolean;
    modal: Record<string, any> | null;
    textModal: Record<string, any> | null;
    diffModal: Record<string, any> | null;
    themeModal: Record<string, any> | null;
    settingsModal: Record<string, any> | null;
    paletteModal: Record<string, any> | null;
    psModal: boolean;
    appVersion: string;
    selfUpdate: Record<string, any> | null;
    confirm: Record<string, any> | null;
    picker: Record<string, any> | null;
    actionMenu: Record<string, any> | null;
    showHelp: boolean;
};
export type CliCommandSpec = {
    name: string;
    aliases: string[];
    group?: 'Core' | 'Maintenance' | 'Ecosystem' | 'Config & Tools';
    summary: string;
    usage: string;
    allowedFlags: string[];
    subactions?: string[];
    /**
     * Reject positional arguments beyond this count with exit 2 (`UNEXPECTED_ARG`).
     */
    maxPositionals?: number;
    examples: string[];
};
export type ParsedCliArgs = {
    rawArgs: string[];
    flags: Set<string>;
    nonFlags: string[];
    cmd: string | null;
    positional: string[];
    cliThemeOverride: string | null;
    cliLimitOverride: string | null;
    cliDiffTarget: string | null;
    cliShow: string | null;
    cliCategoryOverride: string | null;
    cliSourceDir?: string | null;
    cliDir?: string | null;
    cliEmitScript?: string | null;
    cliReproBundle?: string | null;
    cliGroup?: string | null;
    cliFromSnapshot?: string | null;
    cliPassphraseFile?: string | null;
    cliKeyFile?: string | null;
    cliRecoveryKeyFile?: string | null;
    cliRclonePath?: string | null;
    cliGraceDays?: string | null;
    cliMachine?: string | null;
    cliSnapshot?: string | null;
    cliProfile?: string | null;
    cliOnly?: string | null;
    cliExclude?: string | null;
    cliFromHost?: string | null;
    cliHost?: string | null;
    cliStrategy?: string | null;
    cliViewModeOverride: 'simple' | 'full' | null;
    cliIconOverride: 'ascii' | 'nerd' | 'unicode' | null;
    cliMouseOverride: boolean | null;
    cliArgError: string | null;
};
export type CliContext = {
    rawArgs: string[];
    flags: Set<string>;
    cmd: string | null;
    positional: string[];
    jsonMode: boolean;
    plainMode?: boolean;
    quietMode?: boolean;
    verboseMode?: boolean;
    debugMode: boolean;
    noPager: boolean;
    noColor: boolean;
    forceColor: boolean;
    asciiMode: boolean;
    simpleMode: boolean;
    fullMode: boolean;
    cliThemeOverride: string | null;
    cliLimitOverride: string | null;
    cliDiffTarget: string | null;
    cliShow: string | null;
    cliCategoryOverride: string | null;
    cliNote?: string | null;
    cliScope?: string | null;
    cliSourceDir?: string | null;
    cliDir?: string | null;
    cliEmitScript?: string | null;
    cliReproBundle?: string | null;
    cliGroup?: string | null;
    cliFromSnapshot?: string | null;
    cliPassphraseFile?: string | null;
    cliKeyFile?: string | null;
    cliRecoveryKeyFile?: string | null;
    cliRclonePath?: string | null;
    cliGraceDays?: string | null;
    cliMachine?: string | null;
    cliSnapshot?: string | null;
    cliOutPath?: string | null;
    cliSavePath?: string | null;
    cliProfile?: string | null;
    cliOnly?: string | null;
    cliExclude?: string | null;
    cliFromHost?: string | null;
    cliHost?: string | null;
    cliStrategy?: string | null;
    cliViewModeOverride: 'simple' | 'full' | null;
    cliIconOverride: 'ascii' | 'nerd' | 'unicode' | null;
    cliMouseOverride: boolean | null;
    signal?: AbortSignal | null;
    appVersion: string;
    debugLog: (message: string, details?: unknown) => void;
    c: Record<string, any>;
};
export type ApiCallOptions = {
    /**
     * - Optional AbortSignal to cancel the operation.
     */
    signal?: AbortSignal | null;
    /**
     * - Optional positive timeout in milliseconds.
     */
    timeoutMs?: number;
};
export type ApiErrorDetail = {
    /**
     * - Stable machine-readable error code (e.g. `'ABORTED'`, `'TIMEOUT'`, `'INVALID_ARGUMENT'`).
     */
    code: string;
    /**
     * - Human-readable error message.
     */
    message: string;
    /**
     * - Optional structured recovery details (e.g. a partial restore's `restored`, `failedPath`, `preRestoreSnapshotId`).
     */
    details?: Record<string, any>;
};
export type ApiSuccessEnvelope<T> = {
    ok: true;
    schemaVersion: number;
    data: T;
};
export type ApiErrorEnvelope = {
    ok: false;
    schemaVersion: number;
    error: ApiErrorDetail;
};
export type ApiResult<T> = ApiSuccessEnvelope<T> | ApiErrorEnvelope;
export type CliJsonValidationResult = {
    ok: boolean;
    command: string;
    schemaVersion: number;
    errors: string[];
};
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
