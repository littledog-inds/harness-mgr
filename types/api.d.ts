/**
 * Public programmatic ESM API for Harness Manager (`harness-mgr`).
 *
 * All exported async functions return a uniform versioned envelope:
 *   `{ ok: true, schemaVersion: 1, data }`
 *   `{ ok: false, schemaVersion: 1, error: { code, message, details? } }`
 *
 * Zero runtime dependencies. Importing this module performs no CLI parsing,
 * TUI initialization, filesystem writes, or stdout/stderr output.
 */
import { JSON_SCHEMA_VERSION, CLI_JSON_CONTRACTS, CLI_JSON_COMMAND_NAMES, resolveCliJsonContractName, validateCliJsonPayload, validateApiEnvelope } from './json-contracts.js';
export { JSON_SCHEMA_VERSION, CLI_JSON_CONTRACTS, CLI_JSON_COMMAND_NAMES, resolveCliJsonContractName, validateCliJsonPayload, validateApiEnvelope, };
/**
 * Scan installed AI coding harnesses, artifacts, optional companion desktop apps,
 * utilities, and ecosystem summary counts.
 *
 * @param {import('./types.js').ApiCallOptions & {
 *   fresh?: boolean,
 *   includeDesktop?: boolean,
 *   includeUtilities?: boolean,
 *   includeEcosystem?: boolean,
 *   includeVersions?: boolean,
 *   configDir?: string,
 *   cacheDir?: string,
 *   cwd?: string,
 *   homeDir?: string,
 *   appDataDir?: string,
 *   localAppDataDir?: string,
 *   pathEnv?: string,
 *   discoveryRoots?: Record<string, any>,
 *   disableHostDiscoveryRoots?: boolean,
 *   skipCacheWrite?: boolean,
 *   config?: Partial<import('./types.js').HmConfig>,
 *   fetchJson?: Function,
 *   fetchFn?: Function,
 *   registry?: Record<string, any>,
 * }} [opts]
 * @returns {Promise<import('./types.js').ApiResult<{
 *   harnesses: import('./types.js').HarnessItem[],
 *   artifacts: Array<Record<string, any>>,
 *   desktopApps: import('./types.js').DesktopApp[],
 *   utilities: Array<Record<string, any>>,
 *   skills: Array<{ name: string, installedVersion: string | null, source: string | null, commit?: string, sourceType?: string, updatedAt?: string }>,
 *   ecosystemSummary: { mcps: number, skills: number, lsps: number, hooks: number },
 * }>>}
 */
export declare function scanStatus(opts?: import('./types.js').ApiCallOptions & {
    fresh?: boolean;
    includeDesktop?: boolean;
    includeUtilities?: boolean;
    includeEcosystem?: boolean;
    includeVersions?: boolean;
    configDir?: string;
    cacheDir?: string;
    cwd?: string;
    homeDir?: string;
    appDataDir?: string;
    localAppDataDir?: string;
    pathEnv?: string;
    discoveryRoots?: Record<string, any>;
    disableHostDiscoveryRoots?: boolean;
    skipCacheWrite?: boolean;
    config?: Partial<import('./types.js').HmConfig>;
    fetchJson?: Function;
    fetchFn?: Function;
    registry?: Record<string, any>;
}): Promise<import('./types.js').ApiResult<{
    harnesses: import('./types.js').HarnessItem[];
    artifacts: Array<Record<string, any>>;
    desktopApps: import('./types.js').DesktopApp[];
    utilities: Array<Record<string, any>>;
    skills: Array<{
        name: string;
        installedVersion: string | null;
        source: string | null;
        commit?: string;
        sourceType?: string;
        updatedAt?: string;
    }>;
    ecosystemSummary: {
        mcps: number;
        skills: number;
        lsps: number;
        hooks: number;
    };
}>>;
/**
 * Scan local AI coding ecosystem: configs/auth presence, MCP servers & sync matrix,
 * agent skills, LSP servers, rules/instructions, and hooks/plugins.
 *
 * @param {import('./types.js').ApiCallOptions & {
 *   cwd?: string,
 *   homeDir?: string,
 *   appDataDir?: string,
 *   localAppDataDir?: string,
 *   pathEnv?: string,
 *   cacheDir?: string,
 *   installedHarnesses?: import('./types.js').HarnessItem[],
 *   registry?: Record<string, any>,
 *   configDir?: string,
 *   config?: Partial<import('./types.js').HmConfig>,
 *   probeLspVersions?: boolean,
 *   skipCacheWrite?: boolean,
 *   useWorker?: boolean,
 * }} [opts]
 * @returns {Promise<import('./types.js').ApiResult<import('./types.js').EcosystemResult>>}
 */
export declare function scanEcosystem(opts?: import('./types.js').ApiCallOptions & {
    cwd?: string;
    homeDir?: string;
    appDataDir?: string;
    localAppDataDir?: string;
    pathEnv?: string;
    cacheDir?: string;
    installedHarnesses?: import('./types.js').HarnessItem[];
    registry?: Record<string, any>;
    configDir?: string;
    config?: Partial<import('./types.js').HmConfig>;
    probeLspVersions?: boolean;
    skipCacheWrite?: boolean;
    useWorker?: boolean;
}): Promise<import('./types.js').ApiResult<import('./types.js').EcosystemResult>>;
/**
 * Run Harness Doctor diagnostics (`mode: 'host'` default, or fast repo-only `mode: 'project'`).
 *
 * @param {import('./types.js').ApiCallOptions & {
 *   mode?: 'host' | 'project',
 *   project?: boolean,
 *   cwd?: string,
 *   failOn?: 'error' | 'warn',
 *   configDir?: string,
 *   cacheDir?: string,
 *   homeDir?: string,
 *   appDataDir?: string,
 *   localAppDataDir?: string,
 *   pathEnv?: string,
 *   includeDesktop?: boolean,
 *   includeLive?: boolean,
 *   allowWorkspaceMcp?: boolean,
 *   skipDiskFootprints?: boolean,
 *   harnesses?: import('./types.js').HarnessItem[],
 *   artifacts?: Array<Record<string, any>>,
 *   ecosystem?: import('./types.js').EcosystemResult,
 *   discoveryRoots?: Record<string, any>,
 *   disableHostDiscoveryRoots?: boolean,
 *   pathDirs?: string[],
 *   config?: Partial<import('./types.js').HmConfig>,
 * }} [opts]
 * @returns {Promise<import('./types.js').ApiResult<Record<string, any>>>}
 */
export declare function runDoctor(opts?: import('./types.js').ApiCallOptions & {
    mode?: 'host' | 'project';
    project?: boolean;
    cwd?: string;
    failOn?: 'error' | 'warn';
    configDir?: string;
    cacheDir?: string;
    homeDir?: string;
    appDataDir?: string;
    localAppDataDir?: string;
    pathEnv?: string;
    includeDesktop?: boolean;
    includeLive?: boolean;
    allowWorkspaceMcp?: boolean;
    skipDiskFootprints?: boolean;
    harnesses?: import('./types.js').HarnessItem[];
    artifacts?: Array<Record<string, any>>;
    ecosystem?: import('./types.js').EcosystemResult;
    discoveryRoots?: Record<string, any>;
    disableHostDiscoveryRoots?: boolean;
    pathDirs?: string[];
    config?: Partial<import('./types.js').HmConfig>;
}): Promise<import('./types.js').ApiResult<Record<string, any>>>;
/**
 * List entries from the Discover catalog with optional kind, skill-category, trending, and limit filters.
 *
 * @param {import('./types.js').ApiCallOptions & {
 *   kind?: string,
 *   category?: string | null,
 *   onlyNew?: boolean,
 *   trending?: boolean,
 *   limit?: number,
 *   includeInstalled?: boolean,
 *   includeUnsupportedPlatforms?: boolean,
 *   harnesses?: import('./types.js').HarnessItem[],
 *   desktopInfo?: import('./types.js').DesktopScanResult | null,
 *   ecosystem?: import('./types.js').EcosystemResult | null,
 *   registry?: Record<string, any> | null,
 *   useBundledOnly?: boolean,
 *   configDir?: string,
 *   cacheDir?: string,
 *   config?: Partial<import('./types.js').HmConfig>,
 *   platform?: string,
 *   isWsl?: boolean,
 *   cwd?: string,
 *   repoFiles?: readonly string[],
 *   hostProbes?: boolean,
 * }} [opts]
 * @returns {Promise<import('./types.js').ApiResult<{
 *   items: Array<Record<string, any>>,
 *   total: number,
 *   filter: { kind: string, category: string | null, limit: number, onlyNew: boolean, trending: boolean },
 * }>>}
 */
export declare function listDiscoverCatalog(opts?: import('./types.js').ApiCallOptions & {
    kind?: string;
    category?: string | null;
    onlyNew?: boolean;
    trending?: boolean;
    limit?: number;
    includeInstalled?: boolean;
    includeUnsupportedPlatforms?: boolean;
    harnesses?: import('./types.js').HarnessItem[];
    desktopInfo?: import('./types.js').DesktopScanResult | null;
    ecosystem?: import('./types.js').EcosystemResult | null;
    registry?: Record<string, any> | null;
    useBundledOnly?: boolean;
    configDir?: string;
    cacheDir?: string;
    config?: Partial<import('./types.js').HmConfig>;
    platform?: string;
    isWsl?: boolean;
    cwd?: string;
    repoFiles?: readonly string[];
    hostProbes?: boolean;
}): Promise<import('./types.js').ApiResult<{
    items: Array<Record<string, any>>;
    total: number;
    filter: {
        kind: string;
        category: string | null;
        limit: number;
        onlyNew: boolean;
        trending: boolean;
    };
}>>;
/**
 * Check latest upstream versions (and optional GitHub stars) for scanned or provided harnesses.
 *
 * @param {import('./types.js').ApiCallOptions & {
 *   harnesses?: import('./types.js').HarnessItem[],
 *   force?: boolean,
 *   includeStars?: boolean,
 *   skipCacheWrite?: boolean,
 *   configDir?: string,
 *   cacheDir?: string,
 *   discoveryRoots?: Record<string, any>,
 *   disableHostDiscoveryRoots?: boolean,
 *   fetchJson?: Function,
 *   fetchFn?: Function,
 *   env?: Record<string, string | undefined>,
 * }} [opts]
 * @returns {Promise<import('./types.js').ApiResult<{
 *   harnesses: import('./types.js').HarnessItem[],
 *   summary: {
 *     total: number,
 *     installed: number,
 *     outdated: number,
 *     upToDate: number,
 *     ahead: number,
 *     managed: number,
 *     pinned: number,
 *     needsRepair: number,
 *     unknown: number,
 *   },
 * }>>}
 */
export declare function checkVersions(opts?: import('./types.js').ApiCallOptions & {
    harnesses?: import('./types.js').HarnessItem[];
    force?: boolean;
    includeStars?: boolean;
    skipCacheWrite?: boolean;
    configDir?: string;
    cacheDir?: string;
    discoveryRoots?: Record<string, any>;
    disableHostDiscoveryRoots?: boolean;
    fetchJson?: Function;
    fetchFn?: Function;
    env?: Record<string, string | undefined>;
}): Promise<import('./types.js').ApiResult<{
    harnesses: import('./types.js').HarnessItem[];
    summary: {
        total: number;
        installed: number;
        outdated: number;
        upToDate: number;
        ahead: number;
        managed: number;
        pinned: number;
        needsRepair: number;
        unknown: number;
    };
}>>;
/**
 * Snapshot live running AI coding harnesses, companion desktop apps, and WSL2 VM RAM usage.
 *
 * @param {import('./types.js').ApiCallOptions & {
 *   platform?: string,
 *   harnesses?: import('./types.js').HarnessItem[],
 *   desktopApps?: import('./types.js').DesktopApp[],
 *   rawProcesses?: Array<Record<string, any>>,
 *   configDir?: string,
 *   config?: Partial<import('./types.js').HmConfig>,
 * }} [opts]
 * @returns {Promise<import('./types.js').ApiResult<{
 *   available: boolean,
 *   wslVm: { running: boolean, ramBytes: number },
 *   totalAiRamBytes: number,
 *   activeProcesses: Array<Record<string, any>>,
 * }>>}
 */
export declare function listProcesses(opts?: import('./types.js').ApiCallOptions & {
    platform?: string;
    harnesses?: import('./types.js').HarnessItem[];
    desktopApps?: import('./types.js').DesktopApp[];
    rawProcesses?: Array<Record<string, any>>;
    configDir?: string;
    config?: Partial<import('./types.js').HmConfig>;
}): Promise<import('./types.js').ApiResult<{
    available: boolean;
    wslVm: {
        running: boolean;
        ramBytes: number;
    };
    totalAiRamBytes: number;
    activeProcesses: Array<Record<string, any>>;
}>>;
/**
 * List content-addressable local backup snapshots in the backup store.
 *
 * @param {import('./types.js').ApiCallOptions & {
 *   backupDir?: string,
 *   configDir?: string,
 *   homeDir?: string,
 * }} [opts]
 * @returns {Promise<import('./types.js').ApiResult<{
 *   storeDir: string,
 *   snapshots: Array<Record<string, any>>,
 *   totalBlobBytes: number,
 *   blobCount: number,
 *   scanErrors: Array<Record<string, any>>,
 * }>>}
 */
export declare function listBackups(opts?: import('./types.js').ApiCallOptions & {
    backupDir?: string;
    configDir?: string;
    homeDir?: string;
}): Promise<import('./types.js').ApiResult<{
    storeDir: string;
    snapshots: Array<Record<string, any>>;
    totalBlobBytes: number;
    blobCount: number;
    scanErrors: Array<Record<string, any>>;
}>>;
/**
 * Create a new local content-addressable backup snapshot.
 *
 * @param {import('./types.js').ApiCallOptions & {
 *   trigger?: string,
 *   note?: string,
 *   paths?: string[],
 *   backupDir?: string,
 *   configDir?: string,
 *   homeDir?: string,
 *   extraAllowedRoots?: string[],
 * }} [opts]
 * @returns {Promise<import('./types.js').ApiResult<{
 *   snapshot: Record<string, any>,
 *   storeDir: string,
 *   deduplicatedCount: number,
 *   newBlobCount: number,
 *   totalRawBytes: number,
 *   retentionWarning?: string,
 * }>>}
 */
export declare function createBackup(opts?: import('./types.js').ApiCallOptions & {
    trigger?: string;
    note?: string;
    paths?: string[];
    backupDir?: string;
    configDir?: string;
    homeDir?: string;
    extraAllowedRoots?: string[];
}): Promise<import('./types.js').ApiResult<{
    snapshot: Record<string, any>;
    storeDir: string;
    deduplicatedCount: number;
    newBlobCount: number;
    totalRawBytes: number;
    retentionWarning?: string;
}>>;
/**
 * Diff a backup snapshot against current files on disk.
 *
 * @param {string} backupId
 * @param {import('./types.js').ApiCallOptions & {
 *   targetPath?: string | null,
 *   backupDir?: string,
 *   configDir?: string,
 *   homeDir?: string,
 * }} [opts]
 * @returns {Promise<import('./types.js').ApiResult<{
 *   snapshotId: string,
 *   files: Array<Record<string, any>>,
 *   hasErrors: boolean,
 * }>>}
 */
export declare function diffBackup(backupId: string, opts?: import('./types.js').ApiCallOptions & {
    targetPath?: string | null;
    backupDir?: string;
    configDir?: string;
    homeDir?: string;
}): Promise<import('./types.js').ApiResult<{
    snapshotId: string;
    files: Array<Record<string, any>>;
    hasErrors: boolean;
}>>;
/**
 * Restore files from a backup snapshot (supports `dryRun: true` preview mode).
 * A restore that fails partway returns `error.details: { restored, failedPath, preRestoreSnapshotId }`.
 *
 * @param {string} backupId
 * @param {import('./types.js').ApiCallOptions & {
 *   targetPath?: string | null,
 *   dryRun?: boolean,
 *   backupDir?: string,
 *   configDir?: string,
 *   homeDir?: string,
 *   extraAllowedRoots?: string[],
 * }} [opts]
 * @returns {Promise<import('./types.js').ApiResult<{
 *   dryRun: boolean,
 *   snapshotId: string,
 *   preRestoreSnapshotId: string | null,
 *   restored: Array<Record<string, any>>,
 *   skipped: Array<Record<string, any>>,
 *   retentionWarning?: string,
 * }>>}
 */
export declare function restoreBackup(backupId: string, opts?: import('./types.js').ApiCallOptions & {
    targetPath?: string | null;
    dryRun?: boolean;
    backupDir?: string;
    configDir?: string;
    homeDir?: string;
    extraAllowedRoots?: string[];
}): Promise<import('./types.js').ApiResult<{
    dryRun: boolean;
    snapshotId: string;
    preRestoreSnapshotId: string | null;
    restored: Array<Record<string, any>>;
    skipped: Array<Record<string, any>>;
    retentionWarning?: string;
}>>;
/**
 * Load normalized Harness Manager configuration (`config.json`).
 * Defaults to read-only loading (no legacy directory migration or filesystem writes).
 * `configDir` selects the config directory; `homeDir` without `configDir` returns `INVALID_OPTIONS`.
 *
 * @param {import('./types.js').ApiCallOptions & {
 *   configDir?: string,
 *   readOnly?: boolean,
 * }} [opts]
 * @returns {Promise<import('./types.js').ApiResult<{
 *   path: string,
 *   config: import('./types.js').HmConfig,
 * }>>}
 */
export declare function loadConfig(opts?: import('./types.js').ApiCallOptions & {
    configDir?: string;
    readOnly?: boolean;
}): Promise<import('./types.js').ApiResult<{
    path: string;
    config: import('./types.js').HmConfig;
}>>;
/**
 * Atomically persist a configuration patch (or full replacement when `opts.replace === true`).
 * `configDir` selects the config directory; `homeDir` without `configDir` returns `INVALID_OPTIONS`
 * and writes nothing.
 *
 * @param {Record<string, unknown>} config
 * @param {import('./types.js').ApiCallOptions & {
 *   configDir?: string,
 *   replace?: boolean,
 * }} [opts]
 * @returns {Promise<import('./types.js').ApiResult<{
 *   path: string,
 *   config: import('./types.js').HmConfig,
 *   backupId: string | null,
 *   backupWarning?: string,
 * }>>}
 */
export declare function saveConfig(config: Record<string, unknown>, opts?: import('./types.js').ApiCallOptions & {
    configDir?: string;
    replace?: boolean;
}): Promise<import('./types.js').ApiResult<{
    path: string;
    config: import('./types.js').HmConfig;
    backupId: string | null;
    backupWarning?: string;
}>>;
