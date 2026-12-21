// Canonical backup & dotfiles policy: exclusions, target discovery, shell profiles, and retention/cap config (#647).
// Pure helpers plus bounded path resolution; zero runtime dependencies (Node.js built-ins only).

import path from 'node:path';
import { isProtectedAuthFile, isRemoteOrWslUncPath } from './ecosystem/shared.js';
import { extraHarnessConfigFiles, extraHarnessRuleFiles } from './backup-extra-targets.js';
import { listShellProfileLocations } from './shell-profiles/scan.js';
import {
  BACKUP_CONFIG_KEY_ENTRIES,
  BACKUP_RETENTION_LIMITS,
  DEFAULT_BACKUP_CONFIG,
  DEFAULT_BACKUP_RETENTION,
  DEFAULT_MAX_STORE_BYTES,
  MAX_MAX_STORE_BYTES,
  MIN_MAX_STORE_BYTES,
  formatBackupCapBytes,
  mergeBackupConfig,
  normalizeBackupConfig,
  normalizeRetentionTier,
  parseBackupMaxStoreBytes,
  resolveEffectiveBackupPolicy,
} from './config-values.js';

import {
  PORTABLE_DIR_SPECS,
  PORTABLE_FILE_SPECS,
  SKILL_NAMESPACE_NAMES,
  getClaudeDesktopConfigPaths,
} from './backup-portable-specs.js';

export {
  PORTABLE_DIR_SPECS,
  PORTABLE_FILE_SPECS,
  SKILL_NAMESPACE_NAMES,
  getClaudeDesktopConfigPaths,
  BACKUP_CONFIG_KEY_ENTRIES,
  BACKUP_RETENTION_LIMITS,
  DEFAULT_BACKUP_CONFIG,
  DEFAULT_BACKUP_RETENTION,
  DEFAULT_MAX_STORE_BYTES,
  MAX_MAX_STORE_BYTES,
  MIN_MAX_STORE_BYTES,
  formatBackupCapBytes,
  mergeBackupConfig,
  normalizeBackupConfig,
  normalizeRetentionTier,
  parseBackupMaxStoreBytes,
  resolveEffectiveBackupPolicy,
};

/** Always excluded anywhere in a path (VCS, dependencies, credential stores, hm caches). */
export const GLOBAL_EXCLUDED_DIR_SEGMENTS = new Set(['.git', 'node_modules']);
export const AUTH_DIR_SEGMENTS = new Set(['.ssh', '.gnupg']);
export const EPHEMERAL_DIR_SEGMENTS = new Set(['registry-cache']);

/** State/history/transcript directories excluded inside watched roots. */
export const STATE_OR_HISTORY_DIR_SEGMENTS = new Set([
  'sessions',
  'session',
  'history',
  'transcripts',
  'telemetry',
]);

/** Cache/log/store-internal directories excluded inside watched roots. */
export const CACHE_OR_LOG_DIR_SEGMENTS = new Set([
  'cache',
  'caches',
  'logs',
  'backups',
  'blobs',
  'snapshots',
]);

/** Unified directory exclusion set for walkers operating inside a root directory. */
export const EXCLUDED_DIR_SEGMENTS = new Set([
  ...GLOBAL_EXCLUDED_DIR_SEGMENTS,
  ...EPHEMERAL_DIR_SEGMENTS,
  ...CACHE_OR_LOG_DIR_SEGMENTS,
  ...STATE_OR_HISTORY_DIR_SEGMENTS,
]);

export const EXTRA_AUTH_BASENAMES = new Set([
  'hosts.yml',
  'authorized_keys',
  'known_hosts',
  'secring.gpg',
  'pubring.kbx',
  'trustdb.gpg',
  'id_rsa',
  'id_rsa.pub',
  'id_ed25519',
  'id_ed25519.pub',
  'id_ecdsa',
  'id_ecdsa.pub',
  'id_dsa',
  'id_dsa.pub',
]);

export const EXTRA_AUTH_EXT_RE = /\.(?:key|pem|p12|pfx|gpg|asc|pgp|ppk|jks|keystore|kdbx)$/i;

export const SQLITE_OR_HISTORY_EXT_RE =
  /\.(?:sqlite|sqlite3|sqlite-wal|sqlite-shm|db|db-wal|db-shm|ldb|vscdb|jsonl)$/i;

export const SQLITE_OR_HISTORY_BASENAMES = new Set([
  'history.jsonl',
  'history.json',
  'sessions.json',
  'state.json',
  'state.vscdb',
  'state.vscdb.backup',
  'dotfiles-state.json',
]);

export const EPHEMERAL_CACHE_BASENAMES = new Set([
  'version-cache.json',
  'wsl-cache.json',
  'self-update-cache.json',
  'registry-cache.json', 'knowledge-cache.json', 'data-manifest-cache.json',
  'node-lts.json',
]);

export const BINARY_EXT_RE =
  /\.(?:exe|dll|so|dylib|bin|node|wasm|o|obj|a|lib|zip|tar|gz|bz2|xz|7z|png|jpe?g|gif|webp|ico|pdf|mp3|mp4|wav|mov|avi|pyc|pyo|class|jar)$/i;

/** Reasons that represent designed exclusions (never capture failures in auto-backup). */
export const DESIGNED_EXCLUSION_REASONS = new Set([
  'binary',
  'ephemeral-cache',
  'protected-auth',
  'excluded-dir',
  'sqlite-or-history',
]);

/** Reasons that represent missed/incomplete captures in auto-backup & retention. */
export const CAPTURE_FAILURE_REASONS = new Set([
  'changed-identity',
  'read-error',
  'store-cap',
  'entry-cap',
  'walk-limit',
  'max-depth',
  'exceeds-dir-cap',
  'exceeds-size-cap',
  'not-found',
]);

/** Harness path segments shared by auto-backup harness filtering and policy target discovery. */
export const HARNESS_PATH_SEGMENTS = Object.freeze({
  claude: Object.freeze(['.claude', '.claude.json', 'claude']),
  codex: Object.freeze(['.codex']),
  opencode: Object.freeze(['opencode']),
  gemini: Object.freeze(['.gemini']),
  antigravity: Object.freeze(['.gemini']),
  hermes: Object.freeze(['.hermes', 'hermes']),
  pi: Object.freeze(['.pi']),
  cursor: Object.freeze(['.cursor']),
  grok: Object.freeze(['.grok']),
  herdr: Object.freeze(['.herdr']),
});

/**
 * Split a path into lowercased segments without relying on host OS separator.
 *
 * @param {string} rawPath
 * @returns {string[]}
 */
export function getPathSegmentsLower(rawPath) {
  const str = String(rawPath || '').replace(/\\/g, '/');
  const stripped = /^[a-z]:/i.test(str) ? str.slice(2) : str;
  return stripped.split('/').filter(Boolean).map((s) => s.toLowerCase());
}

const ROOTLESS_HARNESS_SEGMENTS = new Set([
  '.claude',
  '.codex',
  'opencode',
  '.gemini',
  '.hermes',
  '.pi',
  '.cursor',
  '.grok',
  '.herdr',
  '.agents',
  'harness-mgr',
]);

/**
 * When no explicit `roots` are provided (e.g. `classifyDotfilePathExclusion`), scope folder-name
 * exclusions (`cache`, `logs`, `backups`, `sessions`) to segments inside a known harness folder
 * so ancestor directories like `/srv/backups/home/alice` or `/var/cache/ci` never falsely exclude targets.
 *
 * @param {string} absPath
 * @returns {string[]}
 */
function getRootlessScopedSegmentsLower(absPath) {
  const segs = getPathSegmentsLower(absPath);
  for (let i = 0; i < segs.length; i += 1) {
    if (ROOTLESS_HARNESS_SEGMENTS.has(segs[i])) return segs.slice(i + 1);
  }
  const claudeIdx = segs.lastIndexOf('claude');
  if (claudeIdx >= 0) return segs.slice(claudeIdx + 1);
  return [];
}

/**
 * Return segments relative to the longest matching root prefix (if any), so temporary ancestor
 * directories named `cache`, `logs`, `backups`, or `sessions` above a sandbox/home root never
 * falsely exclude files inside the root.
 *
 * @param {string} absPath
 * @param {readonly string[] | null | undefined} roots
 * @returns {string[]}
 */
function getRelativeSegmentsLower(absPath, roots) {
  if (!Array.isArray(roots) || roots.length === 0) {
    return getRootlessScopedSegmentsLower(absPath);
  }
  const isWinStyle = process.platform === 'win32' || /^[A-Za-z]:[\\/]/.test(absPath);
  const pathMod = isWinStyle ? path.win32 : path.posix;
  const sep = isWinStyle ? '\\' : '/';
  const resolvedTarget = pathMod.resolve(absPath);
  const cmpTarget = isWinStyle ? resolvedTarget.toLowerCase() : resolvedTarget;
  let bestRootLen = -1;
  let bestRel = null;
  for (const root of roots) {
    if (typeof root !== 'string' || !root.trim()) continue;
    const resolvedRoot = pathMod.resolve(root);
    const cmpRoot = isWinStyle ? resolvedRoot.toLowerCase() : resolvedRoot;
    const cmpPrefix = cmpRoot.endsWith(sep) ? cmpRoot : `${cmpRoot}${sep}`;
    if (cmpTarget === cmpRoot || cmpTarget.startsWith(cmpPrefix)) {
      if (resolvedRoot.length > bestRootLen) {
        bestRootLen = resolvedRoot.length;
        bestRel = cmpTarget === cmpRoot ? '' : resolvedTarget.slice(resolvedRoot.endsWith(sep) ? resolvedRoot.length : resolvedRoot.length + 1);
      }
    }
  }
  if (bestRel === null) return getRootlessScopedSegmentsLower(absPath);
  return bestRel
    .split(/[\\/]+/)
    .map((s) => s.toLowerCase())
    .filter(Boolean);
}

/**
 * True when `filePath` is inside Claude Desktop's managed/synced skills cache
 * (`<...>/.claude/skills/synced/...`, which holds 447+ OOXML `.xsd` schemas and blows the store cap).
 * User-authored skills under other harnesses (e.g. `~/.codex/skills/synced/SKILL.md`) are preserved.
 *
 * @param {string} filePath
 * @returns {boolean}
 */
export function isBundledSyncedSkillsPath(filePath) {
  const pathForSegs =
    path.isAbsolute(filePath) || /^[A-Za-z]:[\\/]/.test(filePath) || /^[\\/]{2}/.test(filePath)
      ? filePath
      : path.resolve(filePath);
  const segs = getPathSegmentsLower(pathForSegs);
  for (let i = 0; i < segs.length - 2; i += 1) {
    if (segs[i] === '.claude' && segs[i + 1] === 'skills' && segs[i + 2] === 'synced') return true;
  }
  return false;
}

/**
 * True when a directory entry name should be pruned during a bounded directory walk.
 * Returns the exclusion reason string or `null`.
 *
 * @param {string} dirName
 * @param {{ parentDir?: string, aliasParentDir?: string, parentName?: string, grandparentName?: string }} [opts]
 * @returns {'protected-auth' | 'sqlite-or-history' | 'ephemeral-cache' | 'excluded-dir' | null}
 */
export function classifyWalkedDirExclusion(dirName, opts = {}) {
  const lower = String(dirName || '').toLowerCase().trim();
  if (!lower) return null;
  if (AUTH_DIR_SEGMENTS.has(lower)) return 'protected-auth';
  if (STATE_OR_HISTORY_DIR_SEGMENTS.has(lower)) return 'sqlite-or-history';
  if (EPHEMERAL_DIR_SEGMENTS.has(lower)) return 'ephemeral-cache';
  if (GLOBAL_EXCLUDED_DIR_SEGMENTS.has(lower) || CACHE_OR_LOG_DIR_SEGMENTS.has(lower)) return 'excluded-dir';
  if (lower === 'synced') {
    if (typeof opts.parentDir === 'string' && opts.parentDir) {
      if (isBundledSyncedSkillsPath(path.join(opts.parentDir, dirName))) return 'excluded-dir';
    }
    if (typeof opts.aliasParentDir === 'string' && opts.aliasParentDir) {
      if (isBundledSyncedSkillsPath(path.join(opts.aliasParentDir, dirName))) return 'excluded-dir';
    }
    if (
      !opts.parentDir &&
      !opts.aliasParentDir &&
      String(opts.parentName || '').toLowerCase() === 'skills' &&
      String(opts.grandparentName || '').toLowerCase() === '.claude'
    ) {
      return 'excluded-dir';
    }
  }
  return null;
}

/**
 * Canonical protected auth/credential/key path predicate shared by backup, dotfiles, and auto-backup.
 *
 * @param {string} filePath
 * @returns {boolean}
 * @feature backup-store
 * @feature secret-redaction
 * @boundary Identifies protected credential, auth, and private key paths excluded from backup snapshots, dotfiles, and restores.
 */
export function isProtectedBackupAuthPath(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return true;
  if (isProtectedAuthFile(filePath)) return true;
  const base = path.basename(filePath).toLowerCase().trim();
  if (!base) return true;
  if (base === '.env' || base.startsWith('.env.')) return true;
  if (EXTRA_AUTH_BASENAMES.has(base)) return true;
  if (EXTRA_AUTH_EXT_RE.test(base)) return true;
  if (
    base.startsWith('id_rsa') ||
    base.startsWith('id_ed25519') ||
    base.startsWith('id_ecdsa') ||
    base.startsWith('id_dsa')
  ) {
    return true;
  }
  const pathForSegs =
    path.isAbsolute(filePath) || /^[A-Za-z]:[\\/]/.test(filePath) || /^[\\/]{2}/.test(filePath)
      ? filePath
      : path.resolve(filePath);
  const segs = getPathSegmentsLower(pathForSegs);
  for (const seg of segs) {
    if (AUTH_DIR_SEGMENTS.has(seg)) return true;
  }
  return false;
}

/**
 * True when `filePath` matches one of hm's own configured local journal paths (`<configDir>/activity.jsonl`
 * or `<configDir>/errors.jsonl`). Never matches arbitrary `.jsonl` files in other directories (#647).
 *
 * @param {string} filePath
 * @param {readonly string[] | null | undefined} allowedJournalPaths
 * @returns {boolean}
 */
function isAllowedHmJournalPath(filePath, allowedJournalPaths) {
  if (!Array.isArray(allowedJournalPaths) || allowedJournalPaths.length === 0) return false;
  const resolved = path.resolve(filePath);
  const normTarget = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  for (const allowed of allowedJournalPaths) {
    if (typeof allowed !== 'string' || !allowed.trim()) continue;
    const absAllowed = path.resolve(allowed);
    const normAllowed = process.platform === 'win32' ? absAllowed.toLowerCase() : absAllowed;
    if (normTarget === normAllowed) return true;
  }
  return false;
}

/**
 * Single canonical path exclusion classifier shared across `backup.js`, `dotfiles.js`, and `auto-backup.js`.
 *
 * @param {string} filePath
 * @param {{ roots?: readonly string[] | null, checkRemoteUnc?: boolean, excludeDotfilesManifest?: boolean, allowedJournalPaths?: readonly string[] | null }} [opts]
 * @returns {'invalid-path' | 'remote-unc' | 'protected-auth' | 'sqlite-or-history' | 'ephemeral-cache' | 'excluded-dir' | 'binary' | null}
 */
export function classifyPolicyPathExclusion(filePath, opts = {}) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) {
    return 'invalid-path';
  }
  if (opts.checkRemoteUnc !== false && isRemoteOrWslUncPath(filePath)) {
    return 'remote-unc';
  }

  const base = path.basename(filePath).toLowerCase().trim();
  if (!base) return 'invalid-path';

  if (isProtectedBackupAuthPath(filePath)) {
    return 'protected-auth';
  }

  const fullSegs = getPathSegmentsLower(filePath);
  for (const seg of fullSegs) {
    if (GLOBAL_EXCLUDED_DIR_SEGMENTS.has(seg)) return 'excluded-dir';
    if (EPHEMERAL_DIR_SEGMENTS.has(seg)) return 'ephemeral-cache';
  }
  if (isBundledSyncedSkillsPath(filePath)) {
    return 'excluded-dir';
  }

  const relSegs = getRelativeSegmentsLower(filePath, opts.roots);
  // Inspect ancestor directory segments (and directory leaf if caller passed a directory path).
  for (const seg of relSegs) {
    if (STATE_OR_HISTORY_DIR_SEGMENTS.has(seg)) return 'sqlite-or-history';
    if (CACHE_OR_LOG_DIR_SEGMENTS.has(seg)) return 'excluded-dir';
  }

  // Preserve hm's own local audit/error journals ONLY for configured hm journal paths (`hm log --clear`), never arbitrary `.jsonl` files.
  if (opts.excludeDotfilesManifest && base === 'hm-dotfiles.json') {
    return 'sqlite-or-history';
  }
  const isAllowedHmJournal = isAllowedHmJournalPath(filePath, opts.allowedJournalPaths);
  if (!isAllowedHmJournal && (SQLITE_OR_HISTORY_BASENAMES.has(base) || SQLITE_OR_HISTORY_EXT_RE.test(base))) {
    return 'sqlite-or-history';
  }

  if (EPHEMERAL_CACHE_BASENAMES.has(base) || base.endsWith('.log')) {
    return 'ephemeral-cache';
  }

  if (BINARY_EXT_RE.test(base)) {
    return 'binary';
  }

  return null;
}

/**
 * Build shell startup profile paths for backup discovery across POSIX, macOS, Linux, WSL, and Windows.
 *
 * @param {{ homeDir?: string, xdgConfigHome?: string, platform?: string, documentsDir?: string, oneDriveDir?: string }} env
 * @returns {string[]}
 */
export function buildShellProfileTargetPaths(env) {
  if (!env?.homeDir) return [];
  const platform = env.platform || process.platform;
  const locations = listShellProfileLocations({
    home: env.homeDir,
    platform,
    documentsDir: env.documentsDir,
    oneDriveDir: env.oneDriveDir,
    xdgConfigHome: env.xdgConfigHome || undefined,
  });
  const out = [];
  const seen = new Set();
  const add = (p) => {
    if (!p) return;
    const key = platform === 'win32' ? p.toLowerCase() : p;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(p);
    }
  };
  for (const loc of locations) add(loc.path);
  // When XDG_CONFIG_HOME is customized on POSIX, also include the standard `~/.config/fish/config.fish` fallback.
  if (platform !== 'win32') {
    add(path.posix.join(env.homeDir, '.config', 'fish', 'config.fish'));
  }
  return out;
}

/**
 * Canonical backup target groups consumed by `backup.js` and `auto-backup.js`.
 *
 * @param {{
 *   homeDir: string,
 *   appData: string,
 *   localAppData: string,
 *   xdgConfigHome: string,
 *   opencodeDirs: string[],
 *   platform?: string,
 *   documentsDir?: string,
 *   oneDriveDir?: string,
 * }} env
 * @param {Record<string, any>} opts
 * @param {{ codexProfileFiles: (opts: any, name: string) => string[], includeShellProfiles?: boolean }} deps
 */
export function buildCanonicalBackupTargets(env, opts, deps) {
  const { homeDir, localAppData, opencodeDirs } = env;
  const platform = env.platform || process.platform;
  const isWin = platform === 'win32';
  const codexProfileFiles = deps.codexProfileFiles;

  const harnessConfigFiles = [
    ...(homeDir
      ? [
          path.join(homeDir, '.claude.json'),
          path.join(homeDir, '.claude', 'settings.json'),
          path.join(homeDir, '.claude', 'settings.local.json'),
          path.join(homeDir, '.claude', 'keybindings.json'),
          path.join(homeDir, '.codex', 'config.toml'),
        ]
      : []),
    ...codexProfileFiles(opts, 'config.toml'),
    ...opencodeDirs.flatMap((d) => [
      path.join(d, 'opencode.json'),
      path.join(d, 'opencode.jsonc'),
      path.join(d, 'tui.json'),
      path.join(d, 'cli.json'),
    ]),
    ...(homeDir
      ? [
          path.join(homeDir, '.gemini', 'settings.json'),
          path.join(homeDir, '.gemini', 'config', 'mcp_config.json'),
          path.join(homeDir, '.gemini', 'antigravity', 'mcp_config.json'),
          path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json'),
          path.join(homeDir, '.gemini', 'antigravity-cli', 'config.json'),
          path.join(homeDir, '.hermes', 'config.yaml'),
          path.join(homeDir, '.hermes', 'config.yml'),
          path.join(homeDir, '.pi', 'agent', 'settings.json'),
          path.join(homeDir, '.cursor', 'mcp.json'),
          path.join(homeDir, '.cursor', 'cli-config.json'),
          path.join(homeDir, '.grok', 'config.json'),
          ...extraHarnessConfigFiles(homeDir, localAppData, isWin),
        ]
      : isWin && localAppData
        ? [path.join(localAppData, 'hermes', 'config.yaml'), path.join(localAppData, 'hermes', 'config.yml')]
        : []),
    ...getClaudeDesktopConfigPaths({ ...env, platform }),
  ];

  const ruleFiles = [
    ...(homeDir ? [path.join(homeDir, '.claude', 'CLAUDE.md'), path.join(homeDir, '.codex', 'AGENTS.md')] : []),
    ...codexProfileFiles(opts, 'AGENTS.md'),
    ...(homeDir ? [path.join(homeDir, '.codex', 'AGENTS.override.md')] : []),
    ...codexProfileFiles(opts, 'AGENTS.override.md'),
    ...(homeDir ? [path.join(homeDir, '.agents', 'AGENTS.md'), path.join(homeDir, '.gemini', 'GEMINI.md')] : []),
    ...opencodeDirs.map((d) => path.join(d, 'AGENTS.md')),
    ...(homeDir
      ? [
          path.join(homeDir, '.hermes', 'SOUL.md'),
          path.join(homeDir, '.hermes', 'MEMORY.md'),
          path.join(homeDir, '.hermes', 'USER.md'),
          path.join(homeDir, '.hermes', 'memories', 'SOUL.md'),
          path.join(homeDir, '.hermes', 'memories', 'MEMORY.md'),
          path.join(homeDir, '.hermes', 'memories', 'USER.md'),
        ]
      : []),
    ...extraHarnessRuleFiles(localAppData, isWin),
  ];

  const hookFiles = homeDir
    ? [path.join(homeDir, '.cursor', 'hooks.json'), path.join(homeDir, '.gemini', 'antigravity-cli', 'hooks.json')]
    : [];

  const hookDirs = [
    ...(homeDir ? [path.join(homeDir, '.claude', 'hooks'), path.join(homeDir, '.claude', 'commands'), path.join(homeDir, '.claude', 'agents')] : []),
    ...opencodeDirs.flatMap((d) => [
      path.join(d, 'commands'),
      path.join(d, 'command'),
      path.join(d, 'agents'),
      path.join(d, 'agent'),
      path.join(d, 'plugins'),
      path.join(d, 'plugin'),
    ]),
    ...(homeDir
      ? [
          path.join(homeDir, '.gemini', 'commands'),
          path.join(homeDir, '.gemini', 'antigravity-cli', 'hooks'),
          path.join(homeDir, '.gemini', 'antigravity-cli', 'plugins'),
          path.join(homeDir, '.gemini', 'antigravity-cli', 'rules'),
        ]
      : []),
  ];

  const skillRoots = [
    ...(homeDir
      ? [
          path.join(homeDir, '.agents', 'skills'),
          path.join(homeDir, '.claude', 'skills'),
          path.join(homeDir, '.gemini', 'antigravity', 'skills'),
          path.join(homeDir, '.hermes', 'skills'),
          path.join(homeDir, '.codex', 'skills'),
          path.join(homeDir, '.cursor', 'skills'),
        ]
      : []),
    ...opencodeDirs.map((d) => path.join(d, 'skills')),
    ...codexProfileFiles(opts, 'skills'),
    ...(isWin && localAppData ? [path.join(localAppData, 'hermes', 'skills')] : []),
  ];

  const shellProfileFiles =
    deps.includeShellProfiles !== false ? buildShellProfileTargetPaths({ ...env, platform }) : [];

  return { harnessConfigFiles, ruleFiles, hookFiles, hookDirs, skillRoots, shellProfileFiles };
}

/**
 * Compute the non-evictable store floor (protected blobs + sidecars) before writing new snapshot blobs.
 * Protected blobs come from snapshots post-write prune cannot delete (pinned, manual unless `includeManual`,
 * explicitly kept IDs, or every existing blob when `skipPrune` is set or manifest scan is incomplete).
 *
 * @param {{ ok: boolean, records: Array<{ fileId?: string, snapshot?: any }> }} loaded
 * @param {{ sizes: Map<string, number>, totalBytes: number, errors?: Array<{ path?: string, code?: string, error?: string }> }} blobScan
 * @param {{ bySnapshotId?: Map<string, number>, unownedBytes?: number, errors?: Array<{ path?: string, code?: string, error?: string, sizeUnknown?: boolean }> }} sidecarSizes
 * @param {Record<string, any>} [opts]
 * @returns {{ ok: boolean, error?: string, protectedBlobs: Set<string>, protectedBlobSizes: Map<string, number>, protectedBytes: number }}
 */
export function computeProtectedStoreFloor(loaded, blobScan, sidecarSizes, opts = {}) {
  const sizes = blobScan?.sizes instanceof Map ? blobScan.sizes : new Map();
  const bySnapSidecar = sidecarSizes?.bySnapshotId instanceof Map ? sidecarSizes.bySnapshotId : new Map();
  const unownedSidecarBytes = Number(sidecarSizes?.unownedBytes) || 0;
  const scanErrors = [
    ...(Array.isArray(blobScan?.errors) ? blobScan.errors : []),
    ...(Array.isArray(sidecarSizes?.errors) ? sidecarSizes.errors.filter((e) => e?.sizeUnknown) : []),
  ];
  if (scanErrors.length > 0) {
    const first = scanErrors[0];
    return {
      ok: false,
      error: `Cannot verify backup store size against cap (${first?.code || 'EIO'}: ${first?.path || 'store scan failed'})`,
      protectedBlobs: new Set(sizes.keys()),
      protectedBlobSizes: new Map(),
      protectedBytes: Infinity,
    };
  }
  let allSidecarBytes = unownedSidecarBytes;
  for (const sz of bySnapSidecar.values()) allSidecarBytes += Number(sz) || 0;

  if (opts?.skipPrune === true || opts?.pruneBlocked === true || !loaded?.ok) {
    const protectedBlobSizes = new Map();
    for (const [sha, sz] of sizes.entries()) protectedBlobSizes.set(sha, Number(sz) || 0);
    return {
      ok: true,
      protectedBlobs: new Set(sizes.keys()),
      protectedBlobSizes,
      protectedBytes: (Number(blobScan?.totalBytes) || 0) + allSidecarBytes,
    };
  }

  const keepIds = new Set();
  if (typeof opts?.keepSnapshotId === 'string' && opts.keepSnapshotId) keepIds.add(opts.keepSnapshotId);
  if (Array.isArray(opts?.keepSnapshotIds)) {
    for (const id of opts.keepSnapshotIds) {
      if (typeof id === 'string' && id) keepIds.add(id);
    }
  }
  const includeManual = opts?.includeManual === true;
  const protectedBlobs = new Set();
  const protectedBlobSizes = new Map();
  let protectedBytes = unownedSidecarBytes;

  for (const rec of loaded.records || []) {
    const snap = rec?.snapshot;
    if (!snap) continue;
    const isProtected =
      snap.pinned === true ||
      keepIds.has(rec.fileId) ||
      keepIds.has(snap.id) ||
      (!includeManual && snap.trigger === 'manual');
    if (!isProtected) continue;
    if (snap.id && bySnapSidecar.has(snap.id)) {
      protectedBytes += Number(bySnapSidecar.get(snap.id)) || 0;
    }
    for (const entry of snap.entries || []) {
      if (entry?.kind === 'file' && typeof entry.sha256 === 'string' && !protectedBlobs.has(entry.sha256)) {
        const physSize = Number(sizes.get(entry.sha256)) || 0;
        protectedBlobs.add(entry.sha256);
        protectedBlobSizes.set(entry.sha256, physSize);
        protectedBytes += physSize;
      }
    }
  }

  return { ok: true, protectedBlobs, protectedBlobSizes, protectedBytes };
}

const PERIODIC_TRIGGER = 'auto:periodic';
const DAY_MS = 86_400_000;

/**
 * Unpinned automatic snapshots outside the retention tiers (#259, #647):
 * per-scope `preOp` newest pre-mutation snapshots, per-scope `daily` + `weekly` periodic snapshots,
 * and `manual` snapshots (when `includeManual` is true). `records` must be newest-first.
 * When `targetScope` is provided, tier limits apply only to that profile's scoped snapshots (plus legacy
 * unscoped snapshots), never pruning another profile's history using the caller's retention settings.
 *
 * @param {Array<{ fileId: string, snapshot: any }>} records
 * @param {boolean} includeManual
 * @param {{ preOp?: number, daily?: number, weekly?: number, manual?: number }} [retention]
 * @param {Set<string>} [partialReasons]
 * @param {string | Set<string> | null} [targetScope]
 * @returns {Set<string>}
 */
export function selectTierExcessIds(
  records,
  includeManual,
  retention = DEFAULT_BACKUP_RETENTION,
  partialReasons = CAPTURE_FAILURE_REASONS,
  targetScope = null
) {
  const excess = new Set();
  const tiersByScope = new Map();
  const preOpByScope = new Map();
  const manualByScope = new Map();
  const targetSet = targetScope instanceof Set ? targetScope : targetScope ? new Set([targetScope]) : null;
  const canonicalTarget = targetSet ? [...targetSet][0] : null;
  const keepPreOp = Number.isFinite(Number(retention?.preOp)) && Number(retention.preOp) >= 1 ? Math.floor(Number(retention.preOp)) : DEFAULT_BACKUP_RETENTION.preOp;
  const keepDaily = Number.isFinite(Number(retention?.daily)) && Number(retention.daily) >= 1 ? Math.floor(Number(retention.daily)) : DEFAULT_BACKUP_RETENTION.daily;
  const keepWeekly = Number.isFinite(Number(retention?.weekly)) && Number(retention.weekly) >= 1 ? Math.floor(Number(retention.weekly)) : DEFAULT_BACKUP_RETENTION.weekly;
  const keepManual = Number.isFinite(Number(retention?.manual)) && Number(retention.manual) >= 1 ? Math.floor(Number(retention.manual)) : DEFAULT_BACKUP_RETENTION.manual;
  for (const rec of records) {
    const { trigger, createdAt, pinned } = rec.snapshot;
    if (pinned === true) continue;
    const rawScope = rec.snapshot.scope || '';
    if (targetSet && rawScope && !targetSet.has(rawScope)) continue;
    const scope = targetSet && rawScope && targetSet.has(rawScope) ? canonicalTarget : rawScope;
    if (trigger === 'manual') {
      if (includeManual) {
        const nextManual = (manualByScope.get(scope) || 0) + 1;
        manualByScope.set(scope, nextManual);
        if (nextManual > keepManual) excess.add(rec.fileId);
      }
      continue;
    }
    if (trigger !== PERIODIC_TRIGGER) {
      const nextPreOp = (preOpByScope.get(scope) || 0) + 1;
      preOpByScope.set(scope, nextPreOp);
      if (nextPreOp > keepPreOp) excess.add(rec.fileId);
      continue;
    }
    if (!tiersByScope.has(scope)) tiersByScope.set(scope, { days: new Map(), weeks: new Set() });
    const { days, weeks } = tiersByScope.get(scope);
    const day = Math.floor((Date.parse(createdAt) || 0) / DAY_MS);
    const week = Math.floor((day + 3) / 7); // Monday-based
    const skipped = Array.isArray(rec.snapshot.skipped) ? rec.snapshot.skipped : [];
    const complete = !skipped.some((s) => partialReasons.has(s?.reason));
    if (days.has(day)) {
      if (complete && days.get(day) === false) days.set(day, true);
      else excess.add(rec.fileId);
    } else if (days.size < keepDaily) {
      days.set(day, complete);
    } else if (!weeks.has(week) && weeks.size < keepWeekly) {
      weeks.add(week);
      days.set(day, complete);
    } else {
      excess.add(rec.fileId);
    }
  }
  return excess;
}


