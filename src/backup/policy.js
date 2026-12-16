// Backup root containment, exclusion classification, retention/scope policy, and legacy path matching.

import { isPathOrSubtreeWindowsMountInWsl } from '../checked-removal.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { ownFd } from '../file-lock.js';
import os from 'node:os';
import path from 'node:path';
import { isBinaryBufferForBackup } from '../backup-catalog-helpers.js';
import { excludedBackupPathReason, isProtectedBackupAuthPath } from '../backup-path-rules.js';
import { resolveEffectiveBackupPolicy } from '../backup-policy.js';
import { loadConfigStrict } from '../config.js';
import { isRemoteOrWslUncPath, resolveLocalPathSafe } from '../ecosystem/shared.js';
import { canonicalPhysicalLeaf, canonicalizeNonLinkPrefix, realpathPhysical, resolveClosestPhysicalPath } from '../physical-dir.js';
import { IS_WIN, getCodexHome, getConfigDir, getLegacyConfigDir } from '../platform.js';
import { MAX_FILE_BYTES, exactFsKey, isAbsolutePathAnyPlatform } from './constants.js';

export { isProtectedBackupAuthPath };

/** An overriding `CODEX_HOME` (or `opts.codexHome`), unless it is, or links to, a network share. */
export function localCodexHome(opts = {}) {
  if (opts?.codexHome === null) return null;
  const raw = (opts.codexHome || (opts.homeDir ? '' : process.env.CODEX_HOME || '')).trim();
  // Never even stat a UNC share: Windows would block while it tries to reach the server.
  if (!raw || isRemoteOrWslUncPath(raw)) return null;
  const dir = getCodexHome(opts.homeDir, { CODEX_HOME: raw });
  return resolveLocalPathSafe(dir, { rejectProtectedAuth: false }).reason === 'remote-unc' ? null : dir;
}

/**
 * Resolve the config directory housing `backups/`.
 */
export function resolveBackupConfigDir(opts = {}) {
  if (opts && typeof opts.configDir === 'string' && opts.configDir.trim()) {
    return path.resolve(opts.configDir.trim());
  }
  if (process.env.HM_CONFIG_DIR && process.env.HM_CONFIG_DIR.trim()) {
    return path.resolve(process.env.HM_CONFIG_DIR.trim());
  }
  return path.resolve(getConfigDir());
}

/**
 * Return `<configDir>/backups` (or explicit `opts.backupDir` / `HM_BACKUP_DIR` when `opts.configDir` is not set).
 */
export function getBackupStoreDir(opts = {}) {
  if (opts && typeof opts.backupDir === 'string' && opts.backupDir.trim()) {
    return path.resolve(opts.backupDir.trim());
  }
  if (!(opts && typeof opts.configDir === 'string' && opts.configDir.trim()) && process.env.HM_BACKUP_DIR && process.env.HM_BACKUP_DIR.trim()) {
    return path.resolve(process.env.HM_BACKUP_DIR.trim());
  }
  return path.join(resolveBackupConfigDir(opts), 'backups');
}

export function isPathInsideOrEqual(candidatePath, rootDir) {
  const normCand = exactFsKey(candidatePath);
  const normRoot = exactFsKey(rootDir);
  if (!normCand || !normRoot) return false;
  if (normCand === normRoot) return true;
  const sep = normRoot.endsWith(path.sep) ? '' : path.sep;
  return normCand.startsWith(normRoot + sep);
}

export function realpathIfExists(p) {
  try {
    return realpathPhysical(p);
  } catch {
    return null;
  }
}

export function getAllowedBackupRoots(opts = {}) {
  const roots = [];
  const seen = new Set();
  const addRoot = (dir) => {
    if (typeof dir !== 'string' || !dir.trim()) return;
    if (isRemoteOrWslUncPath(dir)) return;
    const abs = path.resolve(dir.trim());
    const rootParsed = path.parse(abs).root;
    if (exactFsKey(abs) === exactFsKey(rootParsed)) return;
    const key = exactFsKey(abs);
    if (!seen.has(key)) {
      seen.add(key);
      roots.push(abs);
    }
  };

  const hasExplicitHome = typeof opts?.homeDir === 'string' && opts.homeDir.trim().length > 0;
  const homeDir = hasExplicitHome ? path.resolve(opts.homeDir.trim()) : path.resolve(os.homedir());
  addRoot(homeDir);
  if (opts?.configDir !== null) addRoot(resolveBackupConfigDir(opts));

  if (typeof opts?.appData === 'string' && opts.appData.trim()) addRoot(opts.appData);
  if (typeof opts?.localAppData === 'string' && opts.localAppData.trim()) addRoot(opts.localAppData);
  if (typeof opts?.xdgConfigHome === 'string' && opts.xdgConfigHome.trim()) addRoot(opts.xdgConfigHome);
  if (typeof opts?.documentsDir === 'string' && opts.documentsDir.trim()) addRoot(opts.documentsDir);
  if (typeof opts?.oneDriveDir === 'string' && opts.oneDriveDir.trim()) addRoot(opts.oneDriveDir);

  if (!hasExplicitHome) {
    addRoot(getConfigDir());
    const legacyCfgDir = getLegacyConfigDir();
    if (legacyCfgDir) {
      try {
        const legacyStat = fs.lstatSync(legacyCfgDir);
        if (!legacyStat.isSymbolicLink() && legacyStat.isDirectory()) {
          addRoot(legacyCfgDir);
        }
      } catch {
        // Missing or unreadable legacy dir: leaving it out only narrows the roots backup may read.
      }
    }
    if (process.env.HM_CONFIG_DIR && process.env.HM_CONFIG_DIR.trim()) {
      addRoot(process.env.HM_CONFIG_DIR.trim());
    }
    if (IS_WIN) {
      if (process.env.APPDATA) addRoot(process.env.APPDATA);
      if (process.env.LOCALAPPDATA) addRoot(process.env.LOCALAPPDATA);
      if (process.env.OneDrive) addRoot(process.env.OneDrive);
    }
    if (process.env.XDG_CONFIG_HOME) addRoot(process.env.XDG_CONFIG_HOME);
  }

  // An overriding CODEX_HOME may live outside HOME; its profile files are backup targets, so the
  // directory itself must be an allowed root (#630).
  addRoot(localCodexHome(opts));

  if (typeof opts?.projectRoot === 'string' && opts.projectRoot.trim()) addRoot(opts.projectRoot);
  if (Array.isArray(opts?.extraAllowedRoots)) {
    for (const extra of opts.extraAllowedRoots) addRoot(extra);
  }

  return roots;
}

/** Check whether `filePath` is excluded or outside allowed physical backup roots (#646). */
export function classifyLiveBackupPath(filePath, opts = {}) {
  const configDir = opts?.configDir === null ? '' : resolveBackupConfigDir(opts);
  return classifyPathExclusion(filePath, { allowedRoots: getAllowedBackupRoots(opts), storeDir: getBackupStoreDir(opts), configDir });
}

/** Whether capture would store a link at `linkPath` that points at `rawTarget`. */
export function isCapturableLink(linkPath, rawTarget, opts = {}) {
  const target = path.resolve(path.dirname(linkPath), rawTarget);
  return !isProtectedBackupAuthPath(target) && isPathWithinAllowedRoots(target, getAllowedBackupRoots(opts));
}

export function isLexicalPathInRoots(abs, rootPairs) {
  const matches = (candidate) => rootPairs.some((r) => isPathInsideOrEqual(candidate, r.raw) || isPathInsideOrEqual(candidate, r.real));
  return matches(abs) || (IS_WIN && matches(canonicalizeNonLinkPrefix(abs)));
}

export function isPathWithinAllowedRoots(targetPath, allowedRoots) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return false;
  if (isRemoteOrWslUncPath(targetPath)) return false;
  const absTarget = path.resolve(targetPath);

  const rootPairs = allowedRoots.map((r) => ({
    raw: r,
    real: resolveClosestPhysicalPath(r),
  }));

  const physicalTarget = resolveClosestPhysicalPath(absTarget);
  const lexicalOk = isLexicalPathInRoots(absTarget, rootPairs);
  const physicalOk = rootPairs.some((r) => isPathInsideOrEqual(physicalTarget, r.real));
  return lexicalOk && physicalOk;
}

/** Resolve effective retention tiers, store byte cap, and shell-profile policy from config + per-call opts (#647). */
export function resolveBackupPolicy(opts = {}) {
  let config = null;
  let configUnreadable = false;
  if (opts?.config && typeof opts.config === 'object') {
    config = opts.config;
  } else if (opts?.configDir !== null) {
    try {
      config = loadConfigStrict(opts?.configDir ? { configDir: opts.configDir } : {});
      if (config === null) configUnreadable = true;
    } catch {
      configUnreadable = true;
    }
  }
  const policy = resolveEffectiveBackupPolicy(config, opts);
  const includeShellProfiles =
    typeof opts?.includeShellProfiles === 'boolean'
      ? opts.includeShellProfiles
      : configUnreadable
        ? false
        : policy.includeShellProfiles;
  return { ...policy, includeShellProfiles, configUnreadable };
}

export const expandAllowedRoots = (roots) =>
  Array.isArray(roots) && roots.length
    ? [...new Set(roots.filter(Boolean).flatMap((r) => [path.resolve(r), resolveClosestPhysicalPath(r)].filter(Boolean)))]
    : null;

export const buildAllowedJournalPaths = (cfg) =>
  cfg
    ? [...new Set([path.resolve(cfg), resolveClosestPhysicalPath(cfg)].filter(Boolean).flatMap((d) => [path.join(d, 'activity.jsonl'), path.join(d, 'errors.jsonl')]))]
    : null;

/** Deterministic 16-char scope hash identifying the profile roots sharing a backup store (#647). */
export function computeBackupScope(opts = {}) {
  const hasExplicitHome = typeof opts?.homeDir === 'string' && opts.homeDir.trim().length > 0;
  const homeDir = path.resolve(opts.homeDir || os.homedir());
  // Normalize implicit per-home fallback paths back to '' so callers that expand defaults (e.g. dotfiles)
  // hash to the same scope as callers that leave them unset, while preserving existing legacy scope hashes.
  const normRootOrDefault = (raw, fallback) => {
    if (typeof raw !== 'string' || !raw.trim()) return '';
    const resolved = path.resolve(raw.trim());
    return exactFsKey(resolved) === exactFsKey(path.resolve(fallback)) ? '' : raw;
  };
  const xdgRaw = opts.xdgConfigHome || (hasExplicitHome ? '' : process.env.XDG_CONFIG_HOME || '');
  const winAppDataDef = path.join(homeDir, 'AppData', 'Roaming');
  const winLocalAppDataDef = path.join(homeDir, 'AppData', 'Local');
  const appDataRaw = opts.appData || (hasExplicitHome ? (IS_WIN ? winAppDataDef : '') : process.env.APPDATA || (IS_WIN ? winAppDataDef : ''));
  const localAppDataRaw = opts.localAppData || (hasExplicitHome ? (IS_WIN ? winLocalAppDataDef : '') : process.env.LOCALAPPDATA || (IS_WIN ? winLocalAppDataDef : ''));
  const documentsDir =
    opts?.documentsDir === null
      ? ''
      : typeof opts?.documentsDir === 'string' && opts.documentsDir.trim()
        ? path.resolve(opts.documentsDir.trim())
        : '';
  const oneDriveDir =
    opts?.oneDriveDir === null
      ? ''
      : typeof opts?.oneDriveDir === 'string' && opts.oneDriveDir.trim()
        ? path.resolve(opts.oneDriveDir.trim())
        : !hasExplicitHome && IS_WIN && typeof process.env.OneDrive === 'string' && process.env.OneDrive.trim()
          ? path.resolve(process.env.OneDrive.trim())
          : '';
  const roots = [
    homeDir,
    opts.configDir === null ? '' : resolveBackupConfigDir(opts),
    normRootOrDefault(xdgRaw, path.join(homeDir, '.config')),
    IS_WIN ? path.resolve(appDataRaw) : normRootOrDefault(appDataRaw, winAppDataDef),
    IS_WIN ? path.resolve(localAppDataRaw) : normRootOrDefault(localAppDataRaw, winLocalAppDataDef),
    localCodexHome(opts) || '',
  ];
  if (documentsDir || oneDriveDir) {
    roots.push(documentsDir, oneDriveDir);
  }
  return crypto.createHash('sha256').update(roots.join('\0')).digest('hex').slice(0, 16);
}

/** Scope hash set including the canonical scope plus any pre-#647 raw-path legacy hash (only when watched roots match). */
export function computeCompatibleBackupScopes(opts = {}) {
  const canonical = computeBackupScope(opts);
  const scopes = new Set([canonical]);
  const hasExplicitHome = typeof opts?.homeDir === 'string' && opts.homeDir.trim().length > 0;
  const hasRedirected = Boolean(
    (typeof opts?.documentsDir === 'string' && opts.documentsDir.trim()) ||
    (typeof opts?.oneDriveDir === 'string' && opts.oneDriveDir.trim()) ||
    (!hasExplicitHome && IS_WIN && typeof process.env.OneDrive === 'string' && process.env.OneDrive.trim())
  );
  if (!hasRedirected) {
    const legacyRoots = [path.resolve(opts.homeDir || os.homedir()), opts.configDir === null ? '' : resolveBackupConfigDir(opts), opts.xdgConfigHome || (hasExplicitHome ? '' : process.env.XDG_CONFIG_HOME || ''), opts.appData || (hasExplicitHome ? '' : process.env.APPDATA || ''), opts.localAppData || (hasExplicitHome ? '' : process.env.LOCALAPPDATA || ''), localCodexHome(opts) || ''];
    scopes.add(crypto.createHash('sha256').update(legacyRoots.join('\0')).digest('hex').slice(0, 16));
  }
  return scopes;
}

export function classifyPathRulesOnly(absPath, { storeDir, realStoreDir, allowedRoots = null, allowedJournalPaths = null }) {
  if (storeDir && isPathInsideOrEqual(absPath, storeDir)) {
    return 'backup-store';
  }
  if (realStoreDir && isPathInsideOrEqual(absPath, realStoreDir)) {
    return 'backup-store';
  }

  return excludedBackupPathReason(absPath, { roots: allowedRoots, allowedJournalPaths });
}

export function classifyPathVariants(candidates, storeCtx) {
  for (const candidate of candidates) {
    if (!candidate) continue;
    const rule = classifyPathRulesOnly(candidate, storeCtx);
    if (rule) return rule;
  }
  return null;
}

/**
 * Classify exclusions on BOTH lexical path and reconstructed closest physical ancestor path,
 * comparing physical paths against resolved allowlisted roots (Findings #6, #8, #12).
 */
export function classifyPathExclusion(filePath, { allowedRoots, storeDir, configDir = '' }) {
  if (typeof filePath !== 'string' || !filePath.trim()) return 'invalid-path';
  if (isRemoteOrWslUncPath(filePath)) return 'outside-root';
  if (isPathOrSubtreeWindowsMountInWsl(filePath, { checkSubtree: false })) return 'outside-root';
  const abs = path.resolve(filePath);
  const realStoreDir = storeDir ? resolveClosestPhysicalPath(storeDir) : null;

  // Check backup store BEFORE root containment so store paths always report `backup-store`
  if ((storeDir && isPathInsideOrEqual(abs, storeDir)) || (realStoreDir && isPathInsideOrEqual(abs, realStoreDir))) {
    return 'backup-store';
  }

  // Reconstruct physical path from closest existing ancestor (handles both existing & not-yet-created parents)
  const physicalParentPath = path.join(resolveClosestPhysicalPath(path.dirname(abs)), path.basename(abs));
  if (
    (storeDir && isPathInsideOrEqual(physicalParentPath, storeDir)) ||
    (realStoreDir && isPathInsideOrEqual(physicalParentPath, realStoreDir))
  ) {
    return 'backup-store';
  }

  const canonicalNonLink = IS_WIN ? canonicalizeNonLinkPrefix(abs) : null;
  if (canonicalNonLink && ((storeDir && isPathInsideOrEqual(canonicalNonLink, storeDir)) || (realStoreDir && isPathInsideOrEqual(canonicalNonLink, realStoreDir)))) {
    return 'backup-store';
  }

  const rootPairs = allowedRoots.map((r) => ({
    raw: r,
    real: resolveClosestPhysicalPath(r),
  }));
  const lexicalInRoot = isLexicalPathInRoots(abs, rootPairs);
  const physicalInRoot = rootPairs.some((r) => isPathInsideOrEqual(physicalParentPath, r.real));
  if (!lexicalInRoot || !physicalInRoot) {
    return 'outside-root';
  }

  return classifyPathVariants([abs, physicalParentPath, canonicalNonLink, process.platform !== 'linux' ? canonicalPhysicalLeaf(physicalParentPath) : null], {
    storeDir,
    realStoreDir,
    allowedRoots: rootPairs.flatMap((r) => [r.raw, r.real]),
    allowedJournalPaths: buildAllowedJournalPaths(configDir),
  });
}

/**
 * Inspect raw bytes for NUL bytes (first 8 KiB) or ELF / Mach-O / PE binary signatures.
 */
export function isBinaryBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return false;
  if (buf.length >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) {
    return true;
  }
  if (buf.length >= 4) {
    const u32 = buf.readUInt32BE(0);
    if (
      u32 === 0xfeedface ||
      u32 === 0xfeedfacf ||
      u32 === 0xcefaedfe ||
      u32 === 0xcffaedfe ||
      u32 === 0xcafebabe ||
      u32 === 0xbebafeca
    ) {
      return true;
    }
  }
  const probeLen = Math.min(buf.length, 8192);
  if (buf.subarray(0, probeLen).includes(0)) {
    return true;
  }
  if (buf.length >= 64 && buf[0] === 0x4d && buf[1] === 0x5a) {
    const peOff = buf.readUInt32LE(60);
    if (peOff + 4 <= buf.length && buf[peOff] === 0x50 && buf[peOff + 1] === 0x45 && buf[peOff + 2] === 0x00 && buf[peOff + 3] === 0x00) {
      return true;
    }
  }
  return false;
}

/**
 * Pre-classify a single file against backup.js's own path, size, and binary-content rules
 * using a single-FD bounded header probe (never chains lstat -> readFileSync).
 *
 * @param {string} filePath
 * @param {{ maxFileBytes?: number, storeDir?: string, configDir?: string | null, backupDir?: string, checkContent?: boolean, allowedRoots?: readonly string[], isWsl?: boolean, mountsText?: string | null }} [opts]
 * @returns {{ eligible: boolean, reason: string | null, sizeBytes?: number }}
 */
export function classifyBackupTargetEligibility(filePath, opts = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return { eligible: false, reason: 'invalid-path' };
  }
  if (isRemoteOrWslUncPath(filePath) || isPathOrSubtreeWindowsMountInWsl(filePath, { isWsl: opts.isWsl, mountsText: opts.mountsText, checkSubtree: false })) {
    return { eligible: false, reason: 'outside-root' };
  }
  const abs = path.resolve(filePath);
  const storeDir = opts.storeDir ? path.resolve(opts.storeDir) : getBackupStoreDir(opts);
  const realStoreDir = storeDir ? resolveClosestPhysicalPath(storeDir) : null;

  const physicalParentPath = path.join(resolveClosestPhysicalPath(path.dirname(abs)), path.basename(abs));
  const canonicalNonLink = IS_WIN ? canonicalizeNonLinkPrefix(abs) : null;
  const eligRoots = expandAllowedRoots(Array.isArray(opts.allowedRoots) ? opts.allowedRoots : getAllowedBackupRoots(opts));
  const eligJournals = buildAllowedJournalPaths(opts.configDir === null ? '' : resolveBackupConfigDir(opts));
  const pathRule = classifyPathVariants([abs, physicalParentPath, canonicalNonLink, process.platform !== 'linux' ? canonicalPhysicalLeaf(physicalParentPath) : null], {
    storeDir, realStoreDir, allowedRoots: eligRoots, allowedJournalPaths: eligJournals,
  });
  if (pathRule) return { eligible: false, reason: pathRule };

  const maxFileBytes =
    Number.isFinite(Number(opts.maxFileBytes)) && Number(opts.maxFileBytes) > 0
      ? Math.floor(Number(opts.maxFileBytes))
      : MAX_FILE_BYTES;

  if (opts.checkContent === false) {
    return { eligible: true, reason: null };
  }

  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  try {
    using handle = ownFd(fs.openSync(abs, openFlags));
    const { fd } = handle;
    const st = fs.fstatSync(fd);
    if (typeof st.isSymbolicLink === 'function' && st.isSymbolicLink()) {
      return { eligible: false, reason: 'symlink' };
    }
    if (!st.isFile()) {
      return { eligible: false, reason: 'not-regular-file' };
    }
    if (st.size > maxFileBytes) {
      return { eligible: false, reason: 'exceeds-size-cap', sizeBytes: st.size };
    }
    const probeLen = Math.min(st.size, 8192);
    if (probeLen > 0) {
      const buf = Buffer.allocUnsafe(probeLen);
      let offset = 0;
      while (offset < probeLen) {
        const n = fs.readSync(fd, buf, offset, probeLen - offset, offset);
        if (n <= 0) break;
        offset += n;
      }
      const head = offset === buf.length ? buf : buf.subarray(0, offset);
      if (isBinaryBufferForBackup(head, isBinaryBuffer, abs, null, { partial: true })) {
        return { eligible: false, reason: 'binary', sizeBytes: st.size };
      }
    }
    return { eligible: true, reason: null, sizeBytes: st.size };
  } catch (err) {
    if (err?.code === 'ELOOP') return { eligible: false, reason: 'symlink' };
    if (err?.code === 'ENOENT') return { eligible: false, reason: 'not-found' };
    if (err?.code === 'EISDIR') return { eligible: false, reason: 'not-regular-file' };
    return { eligible: false, reason: 'read-error' };
  }
}

/**
 * Remap legacy pre-rename `<legacyConfigDir>/config.json` and `<legacyConfigDir>/themes/<file>`
 * snapshot entry paths onto the active `harness-mgr` config directory so migrated backups
 * diff against and restore cleanly to the live config/themes paths.
 * When `snapshotEntryKeys` already contains the mapped canonical path (mixed-generation snapshot),
 * preserve the legacy path as distinct so two entries never collide on the same target.
 */
export function remapLegacyConfigEntryPath(entryPath, opts = {}, snapshotEntryKeys = null) {
  if (typeof entryPath !== 'string' || !entryPath.trim()) return entryPath;
  const activeConfigDir = resolveBackupConfigDir(opts);

  // If HM_CONFIG_DIR points to a custom directory unrelated to canonical getConfigDir()
  // (and opts.configDir wasn't explicitly provided), do not remap legacy paths into it.
  const hasExplicitConfigOpt = Boolean(opts && typeof opts.configDir === 'string' && opts.configDir.trim());
  const hasEnvConfigDir = Boolean(process.env.HM_CONFIG_DIR && process.env.HM_CONFIG_DIR.trim());
  if (!hasExplicitConfigOpt && hasEnvConfigDir && exactFsKey(activeConfigDir) !== exactFsKey(getConfigDir())) {
    return entryPath;
  }

  let legacyConfigDir = null;
  if (opts && typeof opts.legacyConfigDir === 'string' && opts.legacyConfigDir.trim()) {
    legacyConfigDir = path.resolve(opts.legacyConfigDir.trim());
  } else if (IS_WIN && opts && typeof opts.localAppData === 'string' && opts.localAppData.trim()) {
    legacyConfigDir = path.join(path.resolve(opts.localAppData.trim()), 'harness-manager');
  } else if (!IS_WIN && opts && typeof opts.xdgConfigHome === 'string' && opts.xdgConfigHome.trim()) {
    legacyConfigDir = path.join(path.resolve(opts.xdgConfigHome.trim()), 'harness-manager');
  } else {
    legacyConfigDir = path.resolve(getLegacyConfigDir());
  }

  if (!legacyConfigDir || exactFsKey(legacyConfigDir) === exactFsKey(activeConfigDir)) {
    return entryPath;
  }

  const absEntry = path.resolve(entryPath);
  const legacyCfgFile = path.join(legacyConfigDir, 'config.json');
  let remapped = null;
  if (exactFsKey(absEntry) === exactFsKey(legacyCfgFile)) {
    remapped = path.join(activeConfigDir, 'config.json');
  } else {
    const legacyThemesDir = path.join(legacyConfigDir, 'themes');
    const normLegacyThemes = exactFsKey(legacyThemesDir);
    const normEntry = exactFsKey(absEntry);
    const sep = normLegacyThemes.endsWith(path.sep) ? '' : path.sep;
    if (normEntry.startsWith(normLegacyThemes + sep)) {
      const relFromThemes = path.relative(legacyThemesDir, absEntry);
      const relSegs = relFromThemes ? relFromThemes.split(/[\\/]+/) : [];
      if (relFromThemes && !relSegs.some((seg) => seg === '..') && !path.isAbsolute(relFromThemes)) {
        remapped = path.join(activeConfigDir, 'themes', relFromThemes);
      }
    }
  }

  if (!remapped) return entryPath;
  if (snapshotEntryKeys instanceof Set && snapshotEntryKeys.has(exactFsKey(remapped))) {
    return entryPath;
  }
  return remapped;
}

export function matchSnapshotEntries(entries, targetPath, snapshotId, opts = {}, snapshotEntryKeys = null, allowLegacyRemap = true) {
  const entryCandidateKeys = (e) => {
    const k1 = exactFsKey(e.path);
    if (!allowLegacyRemap) return [k1];
    const remapped = remapLegacyConfigEntryPath(e.path, opts, snapshotEntryKeys);
    const k2 = exactFsKey(remapped);
    return k2 && k2 !== k1 ? [k1, k2] : [k1];
  };
  if ((targetPath === undefined || targetPath === null) && Array.isArray(opts.targetPaths)) {
    if (opts.targetPaths.length === 0) {
      return { ok: false, code: 'EINVAL', error: 'Restore target paths list cannot be empty' };
    }
    const wanted = new Set(opts.targetPaths.map((p) => exactFsKey(p)));
    const filtered = entries.filter((e) => entryCandidateKeys(e).some((k) => wanted.has(k)));
    return filtered.length > 0
      ? { ok: true, entries: filtered }
      : { ok: false, code: 'ENOENT', error: `No matching target paths found in snapshot ${snapshotId}` };
  }
  if (targetPath === undefined || targetPath === null) {
    return { ok: true, entries };
  }
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    return { ok: false, code: 'EINVAL', error: 'Target path cannot be empty or whitespace' };
  }
  const raw = IS_WIN ? targetPath.trim() : targetPath;
  const resolved = path.resolve(raw);
  const normRaw = exactFsKey(resolved);

  const exact = entries.filter((e) => entryCandidateKeys(e).includes(normRaw));
  if (exact.length > 0) return { ok: true, entries: exact };

  const sep = normRaw.endsWith(path.sep) ? '' : path.sep;
  const underDir = entries.filter((e) => entryCandidateKeys(e).some((k) => k.startsWith(normRaw + sep)));
  if (underDir.length > 0) return { ok: true, entries: underDir };

  // Reserve suffix matching strictly for relative selectors; unmatched absolute paths MUST fail with ENOENT (Round 3 H4)
  if (isAbsolutePathAnyPlatform(raw)) {
    return { ok: false, code: 'ENOENT', error: `Target "${raw}" not found in snapshot ${snapshotId}` };
  }

  const normQueryUnix = raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const cmpQuery = IS_WIN ? normQueryUnix.toLowerCase() : normQueryUnix;
  const suffixMatches = entries.filter((e) => {
    const rawPaths = allowLegacyRemap
      ? [String(e.path || ''), String(remapLegacyConfigEntryPath(e.path, opts, snapshotEntryKeys) || '')]
      : [String(e.path || '')];
    return rawPaths.some((p) => {
      const entryUnix = p.replace(/\\/g, '/').replace(/\/+$/, '');
      const cmpEntry = IS_WIN ? entryUnix.toLowerCase() : entryUnix;
      return cmpEntry === cmpQuery || cmpEntry.endsWith(`/${cmpQuery}`);
    });
  });

  if (suffixMatches.length === 1) {
    return { ok: true, entries: suffixMatches };
  }
  if (suffixMatches.length > 1) {
    const listed = suffixMatches.map((e) => e.path).join(', ');
    return {
      ok: false,
      code: 'EAMBIGUOUS',
      error: `Ambiguous target "${raw}" matches ${suffixMatches.length} files in snapshot ${snapshotId}: ${listed}. Specify a fuller path.`,
      matches: suffixMatches.map((e) => e.path),
    };
  }

  return { ok: false, code: 'ENOENT', error: `Target "${raw}" not found in snapshot ${snapshotId}` };
}
