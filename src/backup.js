// Zero-dependency Content-Addressed Store (CAS) for local file backup & recovery (Issue #199).
// Uses Node stdlib only (node:fs, node:crypto, node:zlib, node:path, node:os).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { isWriteLockPath } from './atomic-stage.js';
import { runWindowsFileOperation } from './windows-file-operation.js';
import { AUTH_DIR_SEGMENTS, EXCLUDED_DIR_SEGMENTS, excludedBackupPathReason, isProtectedBackupAuthPath } from './backup-path-rules.js';
export { isProtectedBackupAuthPath };
import { DANGLING_BACKUP_ACTION, createCheckedInstructionLink, instructionLinkRoot, safeDanglingTarget } from './doctor/dangling-links.js';
import { IS_WIN, getCodexHome, getConfigDir, getLegacyConfigDir, migrateLegacyAppDirs } from './platform.js';
import { validCreationPath, creationReceipt, creationDiff, createdFileId, checkCreatedFile, undoCreation } from './backup-created-file.js';
import { sanitizeText } from './text.js';
import { inspectRestorePath, storeUsesLink } from './backup-restore-path.js';
import { runRestoreWorker } from './backup-restore-worker.js';
import { extraHarnessConfigFiles, extraHarnessRuleFiles } from './backup-extra-targets.js';
import {
  isRemoteOrWslUncPath,
  resolveLocalPathSafe,
} from './ecosystem/shared.js';
import {
  computeLineDiff,
  renderUnifiedDiff,
} from './diff.js';
import {
  writeFileAtomic,
  BACKUP_FSYNC_FALLBACK_CODES,
  sleepSyncMs,
  isPidAlive,
  readRegularFileNoFollowSafe,
  parseLockOwner,
  createLockToken,
  isMissingPathError,
  tryCreateLockFile,
  releaseFileLock,
} from './fs-safe.js';
import { redactSecretsText } from './redaction.js';
import {
  inferStructuredFormat,
  maskStructuredSecrets,
  parseJsoncWithSpans,
  redactStructuredConfigText,
} from './structured-redaction.js';
import { getAppVersion } from './app-version.js';
import { listStatuslineScriptPaths } from './statusline/scan.js';

export const BACKUP_SCHEMA_VERSION = 1;
export const MAX_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_SKILL_DIR_BYTES = 25 * 1024 * 1024; // 25 MiB
export const MAX_STORE_BYTES = 50 * 1024 * 1024; // 50 MiB
export const MAX_SNAPSHOTS = 30;
export const MAX_MANIFEST_BYTES = 4 * 1024 * 1024; // 4 MiB
const MAX_DIR_WALK_DEPTH = 10;
const MAX_DIR_WALK_ENTRIES = 5000;
export const MAX_AUTO_SNAPSHOT_ENTRIES = 2000;
const MAX_NOTE_LENGTH = 240;
const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
const DEFAULT_STALE_LOCK_MS = 30_000;

const SNAPSHOT_ID_RE = /^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6,12}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

const gzipAsync = promisify(zlib.gzip);
const gunzipAsync = promisify(zlib.gunzip);

function yieldAsyncTick(signal = null) {
  return new Promise((/** @type {(value?: void) => void} */ resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    let handle = null;
    const onAbort = () => {
      if (handle !== null) {
        clearImmediate(handle);
        handle = null;
      }
      resolve();
    };
    if (signal) {
      signal.addEventListener?.('abort', onAbort, { once: true });
    }
    handle = setImmediate(() => {
      handle = null;
      if (signal) {
        try {
          signal.removeEventListener?.('abort', onAbort);
        } catch {
          // best-effort: detach the abort listener; the wait already finished
        }
      }
      resolve();
    });
  });
}

function sleepAsyncMs(ms, signal = null) {
  const dur = Math.max(1, Math.min(200, Math.floor(Number(ms) || 25)));
  return new Promise((/** @type {(value?: void) => void} */ resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    let timer = null;
    const onAbort = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      resolve();
    };
    if (signal) {
      signal.addEventListener?.('abort', onAbort, { once: true });
    }
    timer = setTimeout(() => {
      timer = null;
      if (signal) {
        try {
          signal.removeEventListener?.('abort', onAbort);
        } catch {
          // best-effort: detach the abort listener; the wait already finished
        }
      }
      resolve();
    }, dur);
  });
}

/**
 * Exact filesystem path key preserving leading/trailing spaces and quotes on POSIX (Finding #10).
 */
function exactFsKey(p) {
  if (typeof p !== 'string' || !p) return '';
  const resolved = path.resolve(p);
  const root = path.parse(resolved).root;
  const stripped =
    resolved.length > root.length
      ? resolved.replace(IS_WIN ? /[\\/]+$/ : /\/+$/, '')
      : resolved;
  return IS_WIN ? stripped.toLowerCase() : stripped;
}

/**
 * Validate a snapshot ID strictly to prevent path traversal or invalid filenames.
 */
export function isValidSnapshotId(id) {
  return typeof id === 'string' && SNAPSHOT_ID_RE.test(id);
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

function isPathInsideOrEqual(candidatePath, rootDir) {
  const normCand = exactFsKey(candidatePath);
  const normRoot = exactFsKey(rootDir);
  if (!normCand || !normRoot) return false;
  if (normCand === normRoot) return true;
  const sep = normRoot.endsWith(path.sep) ? '' : path.sep;
  return normCand.startsWith(normRoot + sep);
}

function realpathIfExists(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

/**
 * Walk upward from `absPath` to find the closest existing physical ancestor, resolve it via `realpathSync`,
 * and rejoin the remaining non-existent suffix segments (Finding #6).
 */
function resolveClosestPhysicalPath(absPath) {
  const resolved = path.resolve(absPath);
  const direct = realpathIfExists(resolved);
  if (direct) return direct;

  const suffix = [];
  let cur = resolved;
  for (let i = 0; i < 64; i++) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    suffix.unshift(path.basename(cur));
    cur = parent;
    const realAnc = realpathIfExists(cur);
    if (realAnc) {
      return path.join(realAnc, ...suffix);
    }
  }
  return resolved;
}

function getAllowedBackupRoots(opts = {}) {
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
  addRoot(resolveBackupConfigDir(opts));

  if (typeof opts?.appData === 'string' && opts.appData.trim()) addRoot(opts.appData);
  if (typeof opts?.localAppData === 'string' && opts.localAppData.trim()) addRoot(opts.localAppData);
  if (typeof opts?.xdgConfigHome === 'string' && opts.xdgConfigHome.trim()) addRoot(opts.xdgConfigHome);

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
    } else if (process.env.XDG_CONFIG_HOME) {
      addRoot(process.env.XDG_CONFIG_HOME);
    }
  }

  // An overriding CODEX_HOME may live outside HOME; its profile files are backup targets, so the
  // directory itself must be an allowed root (#630).
  addRoot(localCodexHome(opts));

  if (Array.isArray(opts?.extraAllowedRoots)) {
    for (const extra of opts.extraAllowedRoots) addRoot(extra);
  }

  return roots;
}

/** Whether capture would store a link at `linkPath` that points at `rawTarget`. */
export function isCapturableLink(linkPath, rawTarget, opts = {}) {
  const target = path.resolve(path.dirname(linkPath), rawTarget);
  return !isProtectedBackupAuthPath(target) && isPathWithinAllowedRoots(target, getAllowedBackupRoots(opts));
}

function isPathWithinAllowedRoots(targetPath, allowedRoots) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return false;
  if (isRemoteOrWslUncPath(targetPath)) return false;
  const absTarget = path.resolve(targetPath);

  const rootPairs = allowedRoots.map((r) => ({
    raw: r,
    real: resolveClosestPhysicalPath(r),
  }));

  const physicalTarget = resolveClosestPhysicalPath(absTarget);
  const lexicalOk = rootPairs.some((r) => isPathInsideOrEqual(absTarget, r.raw) || isPathInsideOrEqual(absTarget, r.real));
  const physicalOk = rootPairs.some((r) => isPathInsideOrEqual(physicalTarget, r.real));
  return lexicalOk && physicalOk;
}

function classifyPathRulesOnly(absPath, { storeDir, realStoreDir }) {
  if (storeDir && isPathInsideOrEqual(absPath, storeDir)) {
    return 'backup-store';
  }
  if (realStoreDir && isPathInsideOrEqual(absPath, realStoreDir)) {
    return 'backup-store';
  }

  return excludedBackupPathReason(absPath);
}

/**
 * Classify exclusions on BOTH lexical path and reconstructed closest physical ancestor path,
 * comparing physical paths against resolved allowlisted roots (Findings #6, #8, #12).
 */
function classifyPathExclusion(filePath, { allowedRoots, storeDir }) {
  if (typeof filePath !== 'string' || !filePath.trim()) return 'invalid-path';
  if (isRemoteOrWslUncPath(filePath)) return 'outside-root';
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

  const rootPairs = allowedRoots.map((r) => ({
    raw: r,
    real: resolveClosestPhysicalPath(r),
  }));
  const lexicalInRoot = rootPairs.some((r) => isPathInsideOrEqual(abs, r.raw) || isPathInsideOrEqual(abs, r.real));
  const physicalInRoot = rootPairs.some((r) => isPathInsideOrEqual(physicalParentPath, r.real));
  if (!lexicalInRoot || !physicalInRoot) {
    return 'outside-root';
  }

  const lexicalRule = classifyPathRulesOnly(abs, { storeDir, realStoreDir });
  if (lexicalRule) return lexicalRule;

  if (exactFsKey(physicalParentPath) !== exactFsKey(abs)) {
    const physicalRule = classifyPathRulesOnly(physicalParentPath, { storeDir, realStoreDir });
    if (physicalRule) return physicalRule;
  }

  return null;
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
 * @param {{ maxFileBytes?: number, storeDir?: string, configDir?: string, backupDir?: string, checkContent?: boolean }} [opts]
 * @returns {{ eligible: boolean, reason: string | null, sizeBytes?: number }}
 */
export function classifyBackupTargetEligibility(filePath, opts = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return { eligible: false, reason: 'invalid-path' };
  }
  if (isRemoteOrWslUncPath(filePath)) {
    return { eligible: false, reason: 'outside-root' };
  }
  const abs = path.resolve(filePath);
  const storeDir = opts.storeDir ? path.resolve(opts.storeDir) : getBackupStoreDir(opts);
  const realStoreDir = storeDir ? resolveClosestPhysicalPath(storeDir) : null;

  const lexicalRule = classifyPathRulesOnly(abs, { storeDir, realStoreDir });
  if (lexicalRule) {
    return { eligible: false, reason: lexicalRule };
  }
  const physicalParentPath = path.join(resolveClosestPhysicalPath(path.dirname(abs)), path.basename(abs));
  if (exactFsKey(physicalParentPath) !== exactFsKey(abs)) {
    const physicalRule = classifyPathRulesOnly(physicalParentPath, { storeDir, realStoreDir });
    if (physicalRule) {
      return { eligible: false, reason: physicalRule };
    }
  }

  const maxFileBytes =
    Number.isFinite(Number(opts.maxFileBytes)) && Number(opts.maxFileBytes) > 0
      ? Math.floor(Number(opts.maxFileBytes))
      : MAX_FILE_BYTES;

  if (opts.checkContent === false) {
    return { eligible: true, reason: null };
  }

  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  let fd = null;
  try {
    fd = fs.openSync(abs, openFlags);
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
      if (isBinaryBuffer(head)) {
        return { eligible: false, reason: 'binary', sizeBytes: st.size };
      }
    }
    return { eligible: true, reason: null, sizeBytes: st.size };
  } catch (err) {
    if (err?.code === 'ELOOP') return { eligible: false, reason: 'symlink' };
    if (err?.code === 'ENOENT') return { eligible: false, reason: 'not-found' };
    if (err?.code === 'EISDIR') return { eligible: false, reason: 'not-regular-file' };
    return { eligible: false, reason: 'read-error' };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // best-effort close of a read-only handle; the result is already decided
      }
    }
  }
}

/**
 * Validate backup store directories (`backups/`, `backups/blobs/`, `backups/snapshots/`) without following
 * symlinks, handling concurrent `EEXIST` cleanly (Findings #4, #13).
 */
function validateBackupStoreDirs(storeDir, { create = false } = {}) {
  const absStore = path.resolve(storeDir);
  const parentDir = path.dirname(absStore);
  const blobsDir = path.join(absStore, 'blobs');
  const snapshotsDir = path.join(absStore, 'snapshots');

  try {
    const pStat = fs.lstatSync(parentDir);
    if (pStat.isSymbolicLink() || !pStat.isDirectory()) {
      return { ok: false, code: 'EACCES', error: `Refused symlinked or non-directory config root: ${parentDir}` };
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      return { ok: false, code: err?.code || 'EIO', error: err?.message || String(err) };
    }
    if (create) {
      try {
        fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
      } catch (mkErr) {
        if (mkErr?.code !== 'EEXIST') {
          return { ok: false, code: mkErr?.code || 'EIO', error: mkErr?.message || String(mkErr) };
        }
      }
      try {
        const postParent = fs.lstatSync(parentDir);
        if (postParent.isSymbolicLink() || !postParent.isDirectory()) {
          return { ok: false, code: 'EACCES', error: `Refused symlinked or non-directory config root: ${parentDir}` };
        }
      } catch (stErr) {
        return { ok: false, code: stErr?.code || 'EIO', error: stErr?.message || String(stErr) };
      }
    }
  }

  const checkOrCreateDir = (dirPath, label) => {
    let exists = false;
    try {
      const lst = fs.lstatSync(dirPath);
      if (lst.isSymbolicLink() || !lst.isDirectory()) {
        return { ok: false, code: 'EACCES', error: `Refused symlinked or non-directory ${label}: ${dirPath}` };
      }
      exists = true;
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        return { ok: false, code: err?.code || 'EIO', error: err?.message || String(err) };
      }
    }

    if (!exists && create) {
      try {
        fs.mkdirSync(dirPath, { recursive: false, mode: 0o700 });
      } catch (mkErr) {
        if (mkErr?.code !== 'EEXIST') {
          return { ok: false, code: mkErr?.code || 'EIO', error: mkErr?.message || String(mkErr) };
        }
      }
      let post;
      try {
        post = fs.lstatSync(dirPath);
      } catch (stErr) {
        return { ok: false, code: stErr?.code || 'EIO', error: stErr?.message || String(stErr) };
      }
      if (post.isSymbolicLink() || !post.isDirectory()) {
        return { ok: false, code: 'EACCES', error: `Refused symlinked or non-directory ${label}: ${dirPath}` };
      }
      if (!IS_WIN) {
        try {
          fs.chmodSync(dirPath, 0o700);
        } catch {
          // mkdirSync already applied 0o700 and umask can only narrow it, so a failed chmod never widens access.
        }
      }
      exists = true;
    }
    return { ok: true, exists };
  };

  const sCheck = checkOrCreateDir(absStore, 'backup store directory');
  if (!sCheck.ok) return sCheck;
  if (!sCheck.exists) {
    return { ok: true, exists: false, storeDir: absStore, blobsDir, snapshotsDir };
  }

  const realParent = realpathIfExists(parentDir);
  const realStore = realpathIfExists(absStore);
  if (!realParent || !realStore || exactFsKey(realStore) !== exactFsKey(path.join(realParent, path.basename(absStore)))) {
    return { ok: false, code: 'EACCES', error: `Backup store resolved outside expected config directory: ${absStore}` };
  }

  const bCheck = checkOrCreateDir(blobsDir, 'backup blobs directory');
  if (!bCheck.ok) return bCheck;
  if (bCheck.exists) {
    const realBlobs = realpathIfExists(blobsDir);
    if (!realBlobs || exactFsKey(realBlobs) !== exactFsKey(path.join(realStore, 'blobs'))) {
      return { ok: false, code: 'EACCES', error: `Backup blobs directory resolved outside store: ${blobsDir}` };
    }
  }

  const snCheck = checkOrCreateDir(snapshotsDir, 'backup snapshots directory');
  if (!snCheck.ok) return snCheck;
  if (snCheck.exists) {
    const realSnaps = realpathIfExists(snapshotsDir);
    if (!realSnaps || exactFsKey(realSnaps) !== exactFsKey(path.join(realStore, 'snapshots'))) {
      return { ok: false, code: 'EACCES', error: `Backup snapshots directory resolved outside store: ${snapshotsDir}` };
    }
  }

  return { ok: true, exists: true, storeDir: absStore, blobsDir, snapshotsDir };
}

function tryReclaimStaleLock(storeDir, lockPath, staleLockMs) {
  const initial = readRegularFileNoFollowSafe(lockPath);
  if (initial.status === 'missing') return { ok: true, missing: true };
  if (initial.status === 'invalid') {
    return { ok: false, code: 'EACCES', error: 'Refused symlinked or invalid backup store lockfile' };
  }
  if (initial.status !== 'ok' || !initial.st) {
    return { ok: true, reclaimed: false };
  }
  const lst = initial.st;
  const ageMs = Date.now() - lst.mtimeMs;
  if (ageMs < staleLockMs) {
    return { ok: true, reclaimed: false };
  }
  const prevRaw = initial.raw;
  const owner = parseLockOwner(prevRaw);
  // NEVER reclaim a lock whose owner PID is still alive (Round 2 H2)
  const deadOwner = owner !== null && !isPidAlive(owner.pid);
  const corruptOld = owner === null && ageMs >= staleLockMs * 2;
  if (!deadOwner && !corruptOld) {
    return { ok: true, reclaimed: false };
  }

  // Serialize stale-lock reclamation under a secondary atomic guard lock so two concurrent
  // processes cannot unlink a freshly acquired lock created by the other (Round 3 H2).
  const reclaimPath = path.join(storeDir, '.lock.reclaim');
  const reclaimToken = createLockToken();
  const guard = tryCreateLockFile(reclaimPath, reclaimToken);
  if (guard.ok !== true) {
    const reclaimErr = guard.error;
    if (reclaimErr?.code === 'EEXIST') {
      try {
        const rRead = readRegularFileNoFollowSafe(reclaimPath);
        if (rRead.status === 'ok' && rRead.st && Date.now() - rRead.st.mtimeMs >= staleLockMs) {
          const rOwner = parseLockOwner(rRead.raw);
          if ((rOwner && !isPidAlive(rOwner.pid)) || (!rOwner && Date.now() - rRead.st.mtimeMs >= staleLockMs * 2)) {
            fs.unlinkSync(reclaimPath);
          }
        }
      } catch (err) {
        if (!isMissingPathError(err)) {
          return { ok: false, code: err?.code || 'EIO', error: `Could not reclaim stale backup lock guard: ${err?.message || err}` };
        }
      }
    }
    return { ok: true, reclaimed: false };
  }

  try {
    // Re-read via single FD and verify lockfile is STILL the exact dead lock observed before unlinking
    const current = readRegularFileNoFollowSafe(lockPath);
    if (current.status === 'missing') return { ok: true, missing: true };
    if (current.status === 'invalid') {
      return { ok: false, code: 'EACCES', error: 'Refused symlinked or invalid backup store lockfile' };
    }
    if (current.status !== 'ok' || !current.st) {
      return { ok: true, reclaimed: false };
    }
    const curLst = current.st;
    const curRaw = current.raw;
    const sameIdentity =
      prevRaw !== null &&
      curRaw === prevRaw &&
      curLst.mtimeMs === lst.mtimeMs &&
      curLst.size === lst.size &&
      (IS_WIN || curLst.ino === lst.ino);
    if (!sameIdentity) {
      return { ok: true, reclaimed: false };
    }
    fs.unlinkSync(lockPath);
    return { ok: true, reclaimed: true };
  } catch (err) {
    if (err?.code === 'ENOENT') return { ok: true, missing: true };
    return { ok: true, reclaimed: false };
  } finally {
    releaseFileLock(reclaimPath, reclaimToken);
  }
}

function hasExplicitBackupStoreOverride(opts = {}) {
  if (opts && typeof opts.backupDir === 'string' && opts.backupDir.trim()) return true;
  if (process.env.HM_BACKUP_DIR && process.env.HM_BACKUP_DIR.trim()) return true;
  return false;
}

/**
 * Prevent creating a competing empty canonical `harness-mgr/backups/` store while a valid non-symlink
 * legacy `harness-manager/backups/` store exists and its migration is deferred (e.g. locked by an active
 * pre-upgrade hm process or incomplete EXDEV copy). Guard applies whenever the resolved storeDir targets
 * the canonical default backup store — even when callers like `hm config purge` pass `configDir: canonicalCfgDir`.
 */
function ensureDefaultBackupStoreMigrated(storeDir, opts = {}) {
  if (opts.hasExplicitStoreOverride) return { ok: true };
  if (process.env.HM_BACKUP_DIR && process.env.HM_BACKUP_DIR.trim()) {
    return { ok: true };
  }
  const canonicalCfgDir = getConfigDir();
  const canonicalBackups = path.join(canonicalCfgDir, 'backups');
  if (exactFsKey(storeDir) !== exactFsKey(canonicalBackups)) {
    return { ok: true };
  }
  const legacyCfgDir = getLegacyConfigDir();
  const legacyBackups = path.join(legacyCfgDir, 'backups');
  if (exactFsKey(legacyBackups) === exactFsKey(canonicalBackups)) {
    return { ok: true };
  }

  const isRealNonSymlinkDir = (p) => {
    try {
      const st = fs.lstatSync(p);
      return !st.isSymbolicLink() && st.isDirectory();
    } catch {
      return false;
    }
  };

  if (isRealNonSymlinkDir(canonicalBackups)) {
    return { ok: true };
  }
  // Validate BOTH legacyCfgDir and legacyBackups without following symlinks so a symlinked legacy root
  // is safely ignored rather than misreported as ELOCKED.
  if (!isRealNonSymlinkDir(legacyCfgDir) || !isRealNonSymlinkDir(legacyBackups)) {
    return { ok: true };
  }

  const migRes = migrateLegacyAppDirs({ respectEnv: false });

  if (!isRealNonSymlinkDir(canonicalBackups) && isRealNonSymlinkDir(legacyBackups)) {
    const deferredByLockOrIncomplete = Array.isArray(migRes?.skipped)
      ? migRes.skipped.some(
          (s) => s && (s.reason === 'backup-store-locked' || s.reason === 'backup-copy-incomplete')
        )
      : false;
    if (deferredByLockOrIncomplete) {
      return {
        ok: false,
        code: 'ELOCKED',
        error: 'Legacy backup store migration is pending while another hm process holds the lock; retry shortly.',
      };
    }
  }
  return { ok: true };
}

// Both callers use the same acquisition and retry decisions. Only the wait differs.
function tryAcquireBackupStoreLock(lockPath, token, staleLockMs, deadline, backoffMs, retryReclaimed = true) {
  const created = tryCreateLockFile(lockPath, token);
  if (created.ok === true) return { ok: true, acquired: true };
  const err = created.error;
  const acquireError = { ok: false, code: err?.code || 'ELOCKED', error: `Failed to acquire backup store lock: ${err?.message || err}` };
  if (created.opened) return acquireError;
  // Windows reports a lockfile that is mid-delete or held open as any of these (#556).
  const sharingDenied = IS_WIN && ['EACCES', 'EPERM', 'EBUSY'].includes(err?.code);
  if (err?.code !== 'EEXIST' && !sharingDenied) return acquireError;

  const reclaim = tryReclaimStaleLock(path.dirname(lockPath), lockPath, staleLockMs);
  if (!reclaim.ok) return reclaim;
  // A successful reclaim gets one immediate acquisition attempt, even with a zero timeout.
  if (retryReclaimed && (reclaim.reclaimed || (reclaim.missing && !sharingDenied))) {
    return tryAcquireBackupStoreLock(lockPath, token, staleLockMs, deadline, backoffMs, false);
  }
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    if (sharingDenied && reclaim.missing) return acquireError;
    return {
      ok: false,
      code: 'ELOCKED',
      error: `Backup store is locked by another hm process (${lockPath}); try again shortly.`,
    };
  }
  return { ok: true, acquired: false, waitMs: Math.min(backoffMs, remainingMs) };
}

/**
 * Interprocess exclusive store lock via atomic `O_CREAT | O_EXCL | O_WRONLY` lockfile.
 * Never steals a live PID's lock regardless of age, serializes stale reclamation via `.lock.reclaim`,
 * and verifies own token before unlinking.
 */
function withBackupStoreLock(storeDir, fn, opts = {}) {
  const migGuard = ensureDefaultBackupStoreMigrated(storeDir, opts);
  if (!migGuard.ok) return migGuard;
  const create = Boolean(opts.create);
  const dirs = validateBackupStoreDirs(storeDir, { create });
  if (!dirs.ok) return dirs;
  if (!dirs.exists) {
    return fn(dirs);
  }

  const lockPath = path.join(dirs.storeDir, '.store.lock');
  const lockTimeoutMs =
    Number.isFinite(Number(opts.lockTimeoutMs)) && Number(opts.lockTimeoutMs) >= 0
      ? Number(opts.lockTimeoutMs)
      : DEFAULT_LOCK_TIMEOUT_MS;
  const staleLockMs =
    Number.isFinite(Number(opts.staleLockMs)) && Number(opts.staleLockMs) > 0
      ? Number(opts.staleLockMs)
      : DEFAULT_STALE_LOCK_MS;

  const deadline = Date.now() + lockTimeoutMs;
  const token = createLockToken();
  let backoffMs = 15;
  while (true) {
    const attempt = tryAcquireBackupStoreLock(lockPath, token, staleLockMs, deadline, backoffMs);
    if (!attempt.ok) return attempt;
    if (attempt.acquired) break;
    sleepSyncMs(attempt.waitMs);
    backoffMs = Math.min(60, Math.round(backoffMs * 1.4));
  }

  try {
    return fn(dirs);
  } finally {
    releaseFileLock(lockPath, token);
  }
}

async function withBackupStoreLockAsync(storeDir, fn, opts = {}) {
  const signal = opts.signal || null;
  if (signal?.aborted) {
    return { ok: false, code: 'EABORTED', error: 'Backup operation cancelled' };
  }
  // Strictly read-only callers (the MCP `hm_backup_diff` tool): never migrate a legacy store and
  // never create `.store.lock`. A concurrent prune can then surface as a per-file diff error.
  if (opts.lockless === true) {
    const readDirs = validateBackupStoreDirs(storeDir, { create: false });
    if (!readDirs.ok) return readDirs;
    return await fn(readDirs);
  }
  const migGuard = ensureDefaultBackupStoreMigrated(storeDir, opts);
  if (!migGuard.ok) return migGuard;
  const create = Boolean(opts.create);
  const dirs = validateBackupStoreDirs(storeDir, { create });
  if (!dirs.ok) return dirs;
  if (!dirs.exists) {
    return await fn(dirs);
  }

  const lockPath = path.join(dirs.storeDir, '.store.lock');
  const lockTimeoutMs =
    Number.isFinite(Number(opts.lockTimeoutMs)) && Number(opts.lockTimeoutMs) >= 0
      ? Number(opts.lockTimeoutMs)
      : DEFAULT_LOCK_TIMEOUT_MS;
  const staleLockMs =
    Number.isFinite(Number(opts.staleLockMs)) && Number(opts.staleLockMs) > 0
      ? Number(opts.staleLockMs)
      : DEFAULT_STALE_LOCK_MS;

  const deadline = Date.now() + lockTimeoutMs;
  const token = createLockToken();
  let backoffMs = 15;
  while (true) {
    if (signal?.aborted) {
      return { ok: false, code: 'EABORTED', error: 'Backup operation cancelled' };
    }
    const attempt = tryAcquireBackupStoreLock(lockPath, token, staleLockMs, deadline, backoffMs);
    if (!attempt.ok) return attempt;
    if (attempt.acquired) break;
    await sleepAsyncMs(attempt.waitMs, signal);
    backoffMs = Math.min(60, Math.round(backoffMs * 1.4));
  }

  try {
    return await fn(dirs);
  } finally {
    releaseFileLock(lockPath, token);
  }
}

const BACKUP_TMP_FILE_RE = /^\.hm-tmp(?:-\d+-\d+-[0-9a-f]{8}|\.\d+\.\d+\.[0-9a-f]{12}\.tmp)$/;

function isBackupTempFileName(name) {
  return typeof name === 'string' && BACKUP_TMP_FILE_RE.test(name);
}

function writeFileAtomicSecure(destPath, data, mode = 0o600) {
  const safeMode = (Number(mode) & 0o777) || 0o600;
  writeFileAtomic(destPath, data, { mode: safeMode, mkdir: false, tmpPrefix: '.hm-tmp' });
}

/**
 * Non-blocking atomic write for async backup paths (blob, manifest, restore overwrite).
 * Creates an exclusive temp file (`O_CREAT | O_EXCL | O_WRONLY`), flushes asynchronously,
 * and retries transient Windows rename locks via async timer backoff (never `Atomics.wait`).
 */
async function writeFileAtomicSecureAsync(destPath, data, mode = 0o600) {
  const safeMode = (Number(mode) & 0o777) || 0o600;
  const dir = path.dirname(destPath);
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  const tmpName = `.hm-tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  let fh = null;
  let createdTmp = false;
  try {
    fh = await fs.promises.open(
      tmpPath,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
      safeMode
    );
    createdTmp = true;
    let offset = 0;
    while (offset < buf.length) {
      const { bytesWritten } = await fh.write(buf, offset, buf.length - offset);
      if (bytesWritten <= 0) {
        throw Object.assign(new Error('Short write while staging atomic backup file'), { code: 'EIO' });
      }
      offset += bytesWritten;
    }
    try {
      await fh.datasync();
    } catch (dsErr) {
      if (!BACKUP_FSYNC_FALLBACK_CODES.has(dsErr?.code)) {
        throw dsErr;
      }
      try {
        await fh.sync();
      } catch (sErr) {
        if (!BACKUP_FSYNC_FALLBACK_CODES.has(sErr?.code)) {
          throw sErr;
        }
      }
    }
    await fh.close();
    fh = null;
    if (!IS_WIN) {
      try {
        await fs.promises.chmod(tmpPath, safeMode);
      } catch {
        // open() created the file with safeMode and umask can only narrow it, so a failed chmod never widens access.
      }
    }
    const retryDelays = IS_WIN ? [10, 20, 40, 80] : [];
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.promises.rename(tmpPath, destPath);
        createdTmp = false;
        break;
      } catch (renameErr) {
        const retryable =
          IS_WIN &&
          attempt < retryDelays.length &&
          (renameErr?.code === 'EPERM' || renameErr?.code === 'EBUSY' || renameErr?.code === 'EACCES');
        if (!retryable) throw renameErr;
        await sleepAsyncMs(retryDelays[attempt], null);
      }
    }
  } catch (err) {
    if (fh !== null) {
      try {
        await fh.close();
      } catch {
        // best-effort close on the error path; the original error is rethrown below
      }
      fh = null;
    }
    if (createdTmp) {
      try {
        await fs.promises.unlink(tmpPath);
      } catch {
        // best-effort removal of our own temp file; the original error is rethrown below
      }
    }
    throw err;
  }
}

/**
 * Single-FD TOCTOU-safe bounded file reader (`O_RDONLY | O_NOFOLLOW | O_NONBLOCK` where available).
 */
function readFileSingleFdForBackup(filePath, maxBytes = MAX_FILE_BYTES) {
  if (!fs.constants.O_NOFOLLOW) {
    let lst;
    try {
      lst = fs.lstatSync(filePath);
    } catch (err) {
      return { status: 'skip', reason: err?.code === 'ENOENT' ? 'not-found' : 'read-error' };
    }
    if (lst.isSymbolicLink()) {
      let target = null;
      try {
        target = fs.readlinkSync(filePath);
      } catch {
        return { status: 'skip', reason: 'read-error' };
      }
      return {
        status: 'symlink',
        symlinkTarget: target,
        mode: lst.mode & 0o777,
        mtimeMs: Math.trunc(lst.mtimeMs),
      };
    }
    if (!lst.isFile()) {
      return { status: 'skip', reason: 'not-regular-file' };
    }
  }

  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  let fd = null;
  try {
    fd = fs.openSync(filePath, openFlags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      return { status: 'skip', reason: 'not-regular-file' };
    }
    if (st.size > maxBytes) {
      return { status: 'skip', reason: 'exceeds-size-cap' };
    }
    const targetLen = Math.min(st.size, maxBytes + 1);
    const buf = Buffer.allocUnsafe(targetLen);
    let offset = 0;
    while (offset < targetLen) {
      const n = fs.readSync(fd, buf, offset, targetLen - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    if (offset > maxBytes) {
      return { status: 'skip', reason: 'exceeds-size-cap' };
    }
    return {
      status: 'file',
      fileId: createdFileId(st),
      buffer: offset === buf.length ? buf : buf.subarray(0, offset),
      sizeBytes: offset,
      mode: st.mode & 0o777,
      mtimeMs: Math.trunc(st.mtimeMs),
    };
  } catch (err) {
    if (err?.code === 'ELOOP') {
      try {
        const lst = fs.lstatSync(filePath);
        const target = fs.readlinkSync(filePath);
        return {
          status: 'symlink',
          symlinkTarget: target,
          mode: lst.mode & 0o777,
          mtimeMs: Math.trunc(lst.mtimeMs),
        };
      } catch {
        return { status: 'skip', reason: 'read-error' };
      }
    }
    if (err?.code === 'ENOENT') return { status: 'skip', reason: 'not-found' };
    if (err?.code === 'EISDIR') return { status: 'skip', reason: 'not-regular-file' };
    return { status: 'skip', reason: 'read-error' };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // best-effort close of a read-only handle; the result is already decided
      }
    }
  }
}

function readBlobGzBytes(storeDir, expectedSha256, maxBytes = MAX_FILE_BYTES) {
  if (typeof expectedSha256 !== 'string' || !SHA256_HEX_RE.test(expectedSha256)) {
    return { ok: false, code: 'ECORRUPT', error: 'Invalid blob SHA-256 format' };
  }
  const blobPath = path.join(storeDir, 'blobs', `${expectedSha256}.gz`);
  const readCap = maxBytes + 128 * 1024;
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  let fd = null;
  try {
    if (!fs.constants.O_NOFOLLOW) {
      const lst = fs.lstatSync(blobPath);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        return { ok: false, code: 'ECORRUPT', error: `Blob is not a regular file: ${expectedSha256}` };
      }
    }
    fd = fs.openSync(blobPath, openFlags);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > readCap) {
      return { ok: false, code: 'ECORRUPT', error: `Blob invalid or oversized: ${expectedSha256}` };
    }
    const compressedBytes = st.size;
    const buf = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const gzBuf = offset === buf.length ? buf : buf.subarray(0, offset);
    return { ok: true, gzBuf, compressedBytes };
  } catch (err) {
    return {
      ok: false,
      code: 'ECORRUPT',
      error: `Missing or unreadable blob ${expectedSha256}: ${err?.code || err?.message || 'read error'}`,
    };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // best-effort close of a read-only handle; the result is already decided
      }
    }
  }
}

function readAndVerifyBlob(storeDir, expectedSha256, maxBytes = MAX_FILE_BYTES, { keepBuffer = true } = {}) {
  const gzRead = readBlobGzBytes(storeDir, expectedSha256, maxBytes);
  if (!gzRead.ok) return gzRead;

  let rawBuf;
  try {
    rawBuf = zlib.gunzipSync(gzRead.gzBuf, { maxOutputLength: maxBytes });
  } catch (err) {
    return {
      ok: false,
      code: 'ECORRUPT',
      error: `Failed to decompress blob ${expectedSha256}: ${err?.message || 'gunzip error'}`,
    };
  }

  const actualSha = crypto.createHash('sha256').update(rawBuf).digest('hex');
  if (actualSha !== expectedSha256) {
    return {
      ok: false,
      code: 'ECORRUPT',
      error: `SHA-256 integrity mismatch for blob ${expectedSha256} (got ${actualSha})`,
    };
  }
  return {
    ok: true,
    buffer: keepBuffer ? rawBuf : null,
    sizeBytes: rawBuf.length,
    compressedBytes: gzRead.compressedBytes,
    sha256: actualSha,
  };
}

async function readBlobGzBytesAsync(storeDir, expectedSha256, maxBytes = MAX_FILE_BYTES) {
  if (typeof expectedSha256 !== 'string' || !SHA256_HEX_RE.test(expectedSha256)) {
    return { ok: false, code: 'ECORRUPT', error: 'Invalid blob SHA-256 format' };
  }
  const blobPath = path.join(storeDir, 'blobs', `${expectedSha256}.gz`);
  const readCap = maxBytes + 128 * 1024;
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  let fh = null;
  try {
    if (!fs.constants.O_NOFOLLOW) {
      const lst = await fs.promises.lstat(blobPath);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        return { ok: false, code: 'ECORRUPT', error: `Blob is not a regular file: ${expectedSha256}` };
      }
    }
    fh = await fs.promises.open(blobPath, openFlags);
    const st = await fh.stat();
    if (!st.isFile() || st.size > readCap) {
      return { ok: false, code: 'ECORRUPT', error: `Blob invalid or oversized: ${expectedSha256}` };
    }
    const compressedBytes = st.size;
    const buf = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const { bytesRead } = await fh.read(buf, offset, st.size - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    const gzBuf = offset === buf.length ? buf : buf.subarray(0, offset);
    return { ok: true, gzBuf, compressedBytes };
  } catch (err) {
    return {
      ok: false,
      code: 'ECORRUPT',
      error: `Missing or unreadable blob ${expectedSha256}: ${err?.code || err?.message || 'read error'}`,
    };
  } finally {
    if (fh !== null) {
      try {
        await fh.close();
      } catch {
        // best-effort close of a read-only handle; the result is already decided
      }
    }
  }
}

async function readAndVerifyBlobAsync(storeDir, expectedSha256, maxBytes = MAX_FILE_BYTES, { keepBuffer = true } = {}) {
  const gzRead = await readBlobGzBytesAsync(storeDir, expectedSha256, maxBytes);
  if (!gzRead.ok) return gzRead;

  let rawBuf;
  try {
    rawBuf = await gunzipAsync(gzRead.gzBuf, { maxOutputLength: maxBytes });
  } catch (err) {
    return {
      ok: false,
      code: 'ECORRUPT',
      error: `Failed to decompress blob ${expectedSha256}: ${err?.message || 'gunzip error'}`,
    };
  }

  const actualSha = crypto.createHash('sha256').update(rawBuf).digest('hex');
  if (actualSha !== expectedSha256) {
    return {
      ok: false,
      code: 'ECORRUPT',
      error: `SHA-256 integrity mismatch for blob ${expectedSha256} (got ${actualSha})`,
    };
  }
  return {
    ok: true,
    buffer: keepBuffer ? rawBuf : null,
    sizeBytes: rawBuf.length,
    compressedBytes: gzRead.compressedBytes,
    sha256: actualSha,
  };
}

/**
 * Write a content-addressed blob atomically.
 * Checks incremental store budget BEFORE writing a new blob when `remainingBudgetBytes` is supplied (Finding #11).
 */
function writeBlobAtomic(storeDir, blobsDir, rawBuf, { remainingBudgetBytes = Infinity } = {}) {
  const sha256 = crypto.createHash('sha256').update(rawBuf).digest('hex');
  const blobPath = path.join(blobsDir, `${sha256}.gz`);
  let existed = false;
  try {
    const existing = fs.lstatSync(blobPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw Object.assign(new Error(`Refused symlinked or non-file blob path: ${blobPath}`), { code: 'EACCES' });
    }
    existed = true;
    const verified = readAndVerifyBlob(storeDir, sha256, MAX_FILE_BYTES, { keepBuffer: false });
    if (verified.ok) {
      if (existing.size > remainingBudgetBytes) {
        return { ok: false, code: 'ESTORECAP', compressedBytes: existing.size };
      }
      return {
        ok: true,
        sha256,
        blobPath,
        compressedBytes: existing.size,
        deduplicated: true,
        repaired: false,
        createdNew: false,
      };
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }

  const gz = zlib.gzipSync(rawBuf, { level: 6 });
  if (gz.length > remainingBudgetBytes) {
    return { ok: false, code: 'ESTORECAP', compressedBytes: gz.length };
  }
  writeFileAtomicSecure(blobPath, gz, 0o600);
  return {
    ok: true,
    sha256,
    blobPath,
    compressedBytes: gz.length,
    deduplicated: false,
    repaired: existed,
    createdNew: !existed,
  };
}

async function writeBlobAtomicAsync(storeDir, blobsDir, rawBuf, { remainingBudgetBytes = Infinity } = {}) {
  const sha256 = crypto.createHash('sha256').update(rawBuf).digest('hex');
  const blobPath = path.join(blobsDir, `${sha256}.gz`);
  let existed = false;
  try {
    const existing = await fs.promises.lstat(blobPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw Object.assign(new Error(`Refused symlinked or non-file blob path: ${blobPath}`), { code: 'EACCES' });
    }
    existed = true;
    const verified = await readAndVerifyBlobAsync(storeDir, sha256, MAX_FILE_BYTES, { keepBuffer: false });
    if (verified.ok) {
      if (existing.size > remainingBudgetBytes) {
        return { ok: false, code: 'ESTORECAP', compressedBytes: existing.size };
      }
      return {
        ok: true,
        sha256,
        blobPath,
        compressedBytes: existing.size,
        deduplicated: true,
        repaired: false,
        createdNew: false,
      };
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }

  const gz = await gzipAsync(rawBuf, { level: 6 });
  if (gz.length > remainingBudgetBytes) {
    return { ok: false, code: 'ESTORECAP', compressedBytes: gz.length };
  }
  await writeFileAtomicSecureAsync(blobPath, gz, 0o600);
  return {
    ok: true,
    sha256,
    blobPath,
    compressedBytes: gz.length,
    deduplicated: false,
    repaired: existed,
    createdNew: !existed,
  };
}

function generateSnapshotId(nowMs = Date.now()) {
  const dt = new Date(nowMs);
  const pad2 = (n) => String(n).padStart(2, '0');
  const isoCompact =
    `${dt.getUTCFullYear()}${pad2(dt.getUTCMonth() + 1)}${pad2(dt.getUTCDate())}` +
    `T${pad2(dt.getUTCHours())}${pad2(dt.getUTCMinutes())}${pad2(dt.getUTCSeconds())}Z`;
  const shortId = crypto.randomBytes(4).toString('hex');
  return `${isoCompact}-${shortId}`;
}

function walkDirectoryBounded(rootDir, { maxDepth = MAX_DIR_WALK_DEPTH, maxEntries = MAX_DIR_WALK_ENTRIES } = {}) {
  const files = [];
  const skipped = [];
  const stack = [{ dir: path.resolve(rootDir), depth: 0 }];
  let visited = 0;

  while (stack.length > 0) {
    const { dir, depth } = stack.pop();
    if (depth > maxDepth) continue;
    let d = null;
    try {
      d = fs.opendirSync(dir);
      let ent;
      while ((ent = d.readSync()) !== null) {
        if (visited >= maxEntries) {
          skipped.push({ path: path.join(dir, ent.name), reason: 'walk-limit' });
          break;
        }
        visited += 1;
        const nameLower = ent.name.toLowerCase();
        const full = path.join(dir, ent.name);
        if (EXCLUDED_DIR_SEGMENTS.has(nameLower)) {
          skipped.push({ path: full, reason: 'excluded-dir' });
          continue;
        }
        if (AUTH_DIR_SEGMENTS.has(nameLower)) {
          skipped.push({ path: full, reason: 'protected-auth' });
          continue;
        }
        if (ent.isSymbolicLink()) {
          files.push(full);
        } else if (ent.isDirectory()) {
          if (depth < maxDepth) {
            stack.push({ dir: full, depth: depth + 1 });
          } else {
            skipped.push({ path: full, reason: 'max-depth' });
          }
        } else if (ent.isFile()) {
          files.push(full);
        }
      }
    } catch {
      skipped.push({ path: dir, reason: 'read-error' });
    } finally {
      if (d) {
        try {
          d.closeSync();
        } catch {
          // best-effort close of a directory handle; the scan result is already decided
        }
      }
    }
  }
  files.sort((a, b) => a.localeCompare(b));
  return { files, skipped };
}

/**
 * Detailed discovery returning `{ targets, skipped }` (including XDG_CONFIG_HOME for OpenCode — Finding #14).
 */
/**
 * Returns a check that no directory above `p` links to a network share: on Windows, even `lstat`
 * through such a link blocks until the server times out. Results are cached per directory.
 */
export function createLocalAncestryCheck() {
  const cache = new Map();
  // One `lstat` per directory: only links need the full walk, and this runs on every signature check.
  const isLocalDir = (dir) => {
    let local = cache.get(dir);
    if (local === undefined) {
      const parent = path.dirname(dir);
      local = parent === dir || isLocalDir(parent);
      if (local && parent !== dir) {
        try {
          if (fs.lstatSync(dir).isSymbolicLink()) {
            local = resolveLocalPathSafe(dir, { rejectProtectedAuth: false }).reason !== 'remote-unc';
          } else if (process.platform === 'win32') {
            // A mapped drive shows an ordinary directory whose real path is a share.
            local = !isRemoteOrWslUncPath(fs.realpathSync.native(dir));
          }
        } catch {
          // Missing: nothing to follow. Any other error keeps the parent's answer; the caller's own lstat then records the path as skipped.
        }
      }
      cache.set(dir, local);
    }
    return local;
  };
  return (p) => isLocalDir(path.dirname(path.resolve(p)));
}

/** An overriding `CODEX_HOME` (or `opts.codexHome`), unless it is, or links to, a network share. */
export function localCodexHome(opts = {}) {
  const raw = (opts.codexHome || (opts.homeDir ? '' : process.env.CODEX_HOME || '')).trim();
  // Never even stat a UNC share: Windows would block while it tries to reach the server.
  if (!raw || isRemoteOrWslUncPath(raw)) return null;
  const dir = getCodexHome(opts.homeDir, { CODEX_HOME: raw });
  return resolveLocalPathSafe(dir, { rejectProtectedAuth: false }).reason === 'remote-unc' ? null : dir;
}

/** The same file inside an overriding `CODEX_HOME` (or `opts.codexHome`), if one is set. */
function codexProfileFiles(opts, name) {
  const dir = localCodexHome(opts);
  return dir ? [path.join(dir, name)] : [];
}

/**
 * Local script files that statusline commands reference (#667). Never throws: a scan problem
 * only means no statusline script is added.
 */
function statuslineScriptTargets(homeDir, hasExplicitHome, opts) {
  if (opts.skipStatuslineScripts) return [];
  try {
    return listStatuslineScriptPaths({ homeDir, env: hasExplicitHome ? {} : process.env, cwd: null });
  } catch {
    return [];
  }
}

/** A path we may not look at is a missed capture; only a missing one is nothing to back up. */
function noteInaccessible(skipped, filePath, err) {
  if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') skipped.push({ path: filePath, reason: 'read-error' });
}

export function discoverBackupTargetsDetailed(opts = {}) {
  const hasExplicitHome = typeof opts?.homeDir === 'string' && opts.homeDir.trim().length > 0;
  const homeDir = hasExplicitHome ? path.resolve(opts.homeDir.trim()) : path.resolve(os.homedir());
  const configDir = resolveBackupConfigDir(opts);
  const storeDir = getBackupStoreDir(opts);
  const allowedRoots = getAllowedBackupRoots(opts);

  const appData =
    typeof opts?.appData === 'string' && opts.appData.trim()
      ? path.resolve(opts.appData.trim())
      : hasExplicitHome
        ? path.join(homeDir, 'AppData', 'Roaming')
        : process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');

  const localAppData =
    typeof opts?.localAppData === 'string' && opts.localAppData.trim()
      ? path.resolve(opts.localAppData.trim())
      : hasExplicitHome
        ? path.join(homeDir, 'AppData', 'Local')
        : process.env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');

  // Effective XDG_CONFIG_HOME for OpenCode config, rules, commands, agents, and skills (Finding #14)
  const xdgConfigHome =
    typeof opts?.xdgConfigHome === 'string' && opts.xdgConfigHome.trim()
      ? path.resolve(opts.xdgConfigHome.trim())
      : !hasExplicitHome && !IS_WIN && process.env.XDG_CONFIG_HOME && process.env.XDG_CONFIG_HOME.trim()
        ? path.resolve(process.env.XDG_CONFIG_HOME.trim())
        : path.join(homeDir, '.config');

  const opencodeDirs = [];
  const seenOpenCode = new Set();
  for (const dir of [path.join(xdgConfigHome, 'opencode'), path.join(homeDir, '.config', 'opencode')]) {
    const k = exactFsKey(dir);
    if (!seenOpenCode.has(k)) {
      seenOpenCode.add(k);
      opencodeDirs.push(dir);
    }
  }

  const isReachable = createLocalAncestryCheck();
  const seen = new Set();
  const discovered = [];
  const skipped = [];
  const walkOpts = {
    maxDepth: Number.isFinite(Number(opts.maxWalkDepth)) ? Number(opts.maxWalkDepth) : MAX_DIR_WALK_DEPTH,
    maxEntries: Number.isFinite(Number(opts.maxWalkEntries)) ? Number(opts.maxWalkEntries) : MAX_DIR_WALK_ENTRIES,
  };

  const addFileIfExists = (filePath, category, groupDir = null) => {
    if (!filePath) return;
    if (isRemoteOrWslUncPath(filePath) || !isReachable(filePath)) return;
    opts.onCandidate?.(path.resolve(filePath));
    const abs = path.resolve(filePath);
    const key = exactFsKey(abs);
    if (seen.has(key)) return;
    const excl = classifyPathExclusion(abs, { allowedRoots, storeDir });
    if (excl) {
      try {
        fs.lstatSync(abs);
        if (excl !== 'backup-store') skipped.push({ path: abs, reason: excl });
      } catch (err) {
        if (!isMissingPathError(err) && excl !== 'backup-store') skipped.push({ path: abs, reason: excl });
      }
      return;
    }
    try {
      const lst = fs.lstatSync(abs);
      if (!lst.isFile() && !lst.isSymbolicLink()) return;
    } catch (err) {
      noteInaccessible(skipped, abs, err);
      return;
    }
    seen.add(key);
    discovered.push({ path: abs, category, ...(groupDir ? { groupDir } : {}) });
  };

  const addDirFiles = (dirPath, category, perChildGroup = false) => {
    if (!dirPath) return;
    if (isRemoteOrWslUncPath(dirPath) || !isReachable(dirPath)) return;
    opts.onCandidate?.(path.resolve(dirPath));
    const absDir = path.resolve(dirPath);
    let st;
    try {
      st = fs.lstatSync(absDir);
    } catch (err) {
      noteInaccessible(skipped, absDir, err);
      return;
    }
    if (st.isSymbolicLink()) {
      skipped.push({ path: absDir, reason: 'symlink-dir' });
      return;
    }
    if (!st.isDirectory()) return;
    if (!isPathWithinAllowedRoots(absDir, allowedRoots)) {
      skipped.push({ path: absDir, reason: 'outside-root' });
      return;
    }

    if (perChildGroup) {
      let d = null;
      try {
        d = fs.opendirSync(absDir);
        let ent;
        while ((ent = d.readSync()) !== null) {
          const childPath = path.join(absDir, ent.name);
          if (ent.isSymbolicLink()) {
            skipped.push({ path: childPath, reason: 'symlink-dir' });
            continue;
          }
          if (ent.isDirectory()) {
            const walked = walkDirectoryBounded(childPath, walkOpts);
            for (const sk of walked.skipped) skipped.push(sk);
            for (const f of walked.files) {
              addFileIfExists(f, category, childPath);
            }
          } else if (ent.isFile()) {
            addFileIfExists(childPath, category, absDir);
          }
        }
      } catch {
        skipped.push({ path: absDir, reason: 'read-error' });
      } finally {
        if (d) {
          try {
            d.closeSync();
          } catch {
            // best-effort close of a directory handle; the scan result is already decided
          }
        }
      }
      return;
    }

    const walked = walkDirectoryBounded(absDir, walkOpts);
    for (const sk of walked.skipped) skipped.push(sk);
    for (const f of walked.files) {
      addFileIfExists(f, category, absDir);
    }
  };

  // 1. hm config + custom themes
  addFileIfExists(path.join(configDir, 'config.json'), 'hm-config');
  addFileIfExists(path.join(configDir, 'statusline.json'), 'hm-config');
  addDirFiles(path.join(configDir, 'themes'), 'hm-themes', false);

  // 2. Harness configs & global MCP/LSP configs
  const harnessConfigFiles = [
    path.join(homeDir, '.claude.json'),
    path.join(homeDir, '.claude', 'settings.json'),
    path.join(homeDir, '.claude', 'settings.local.json'),
    path.join(homeDir, '.claude', 'keybindings.json'),
    path.join(homeDir, '.codex', 'config.toml'),
    ...codexProfileFiles(opts, 'config.toml'),
    ...opencodeDirs.flatMap((d) => [
      path.join(d, 'opencode.json'),
      path.join(d, 'opencode.jsonc'),
      path.join(d, 'tui.json'),
      path.join(d, 'cli.json'),
    ]),
    path.join(homeDir, '.gemini', 'settings.json'),
    path.join(homeDir, '.gemini', 'antigravity', 'mcp_config.json'),
    path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json'),
    path.join(homeDir, '.gemini', 'antigravity-cli', 'config.json'),
    path.join(homeDir, '.hermes', 'config.yaml'),
    path.join(homeDir, '.hermes', 'config.yml'),
    path.join(homeDir, '.pi', 'agent', 'settings.json'),
    path.join(homeDir, '.cursor', 'mcp.json'),
    path.join(homeDir, '.cursor', 'cli-config.json'),
    path.join(homeDir, '.grok', 'config.json'),
  ];
  harnessConfigFiles.push(...extraHarnessConfigFiles(homeDir, localAppData, IS_WIN));
  if (IS_WIN) {
    harnessConfigFiles.push(path.join(appData, 'Claude', 'claude_desktop_config.json'));
  } else if (process.platform === 'darwin') {
    harnessConfigFiles.push(
      path.join(homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'),
      path.join(xdgConfigHome, 'Claude', 'claude_desktop_config.json'),
      path.join(homeDir, '.config', 'Claude', 'claude_desktop_config.json')
    );
  } else {
    harnessConfigFiles.push(
      path.join(xdgConfigHome, 'Claude', 'claude_desktop_config.json'),
      path.join(homeDir, '.config', 'Claude', 'claude_desktop_config.json')
    );
  }
  for (const f of harnessConfigFiles) {
    addFileIfExists(f, 'harness-config');
  }

  // 3. Global rules & instructions
  const ruleFiles = [
    path.join(homeDir, '.claude', 'CLAUDE.md'),
    path.join(homeDir, '.codex', 'AGENTS.md'),
    ...codexProfileFiles(opts, 'AGENTS.md'),
    path.join(homeDir, '.codex', 'AGENTS.override.md'),
    ...codexProfileFiles(opts, 'AGENTS.override.md'),
    path.join(homeDir, '.agents', 'AGENTS.md'),
    path.join(homeDir, '.gemini', 'GEMINI.md'),
    ...opencodeDirs.map((d) => path.join(d, 'AGENTS.md')),
    path.join(homeDir, '.hermes', 'SOUL.md'),
    path.join(homeDir, '.hermes', 'MEMORY.md'),
    path.join(homeDir, '.hermes', 'USER.md'),
    path.join(homeDir, '.hermes', 'memories', 'SOUL.md'),
    path.join(homeDir, '.hermes', 'memories', 'MEMORY.md'),
    path.join(homeDir, '.hermes', 'memories', 'USER.md'),
    ...extraHarnessRuleFiles(localAppData, IS_WIN),
  ];
  for (const f of ruleFiles) {
    addFileIfExists(f, 'rules');
  }

  // 4. Global hooks, commands, and agent configs (aligned with src/ecosystem/hooks.js)
  const hookFiles = [
    path.join(homeDir, '.cursor', 'hooks.json'),
    path.join(homeDir, '.gemini', 'antigravity-cli', 'hooks.json'),
  ];
  for (const f of hookFiles) {
    addFileIfExists(f, 'hooks');
  }
  const hookDirs = [
    path.join(homeDir, '.claude', 'hooks'),
    path.join(homeDir, '.claude', 'commands'),
    path.join(homeDir, '.claude', 'agents'),
    ...opencodeDirs.flatMap((d) => [
      path.join(d, 'commands'),
      path.join(d, 'command'),
      path.join(d, 'agents'),
      path.join(d, 'agent'),
      path.join(d, 'plugins'),
      path.join(d, 'plugin'),
    ]),
    path.join(homeDir, '.gemini', 'commands'),
    path.join(homeDir, '.gemini', 'antigravity-cli', 'hooks'),
    path.join(homeDir, '.gemini', 'antigravity-cli', 'plugins'),
    path.join(homeDir, '.gemini', 'antigravity-cli', 'rules'),
  ];
  for (const d of hookDirs) {
    addDirFiles(d, 'hooks', false);
  }

  // 4b. Local scripts referenced by statusline commands (#667); allowed roots and secret
  // exclusions apply through addFileIfExists like every other target.
  for (const f of statuslineScriptTargets(homeDir, hasExplicitHome, opts)) {
    addFileIfExists(f, 'statusline');
  }

  // 5. Global skill directories
  const skillRoots = [
    path.join(homeDir, '.agents', 'skills'),
    path.join(homeDir, '.claude', 'skills'),
    path.join(homeDir, '.gemini', 'antigravity', 'skills'),
    path.join(homeDir, '.hermes', 'skills'),
    path.join(homeDir, '.codex', 'skills'),
    ...opencodeDirs.map((d) => path.join(d, 'skills')),
    path.join(homeDir, '.cursor', 'skills'),
  ];
  if (IS_WIN) {
    skillRoots.push(path.join(localAppData, 'hermes', 'skills'));
  }
  for (const root of opts.skipSkills ? [] : skillRoots) {
    addDirFiles(root, 'skills', true);
  }

  return { targets: discovered, skipped };
}

async function walkDirectoryBoundedAsync(
  rootDir,
  { maxDepth = MAX_DIR_WALK_DEPTH, maxEntries = MAX_DIR_WALK_ENTRIES, signal = null, onDir = null } = {}
) {
  const files = [];
  const skipped = [];
  const stack = [{ dir: path.resolve(rootDir), depth: 0 }];
  let visited = 0;

  while (stack.length > 0) {
    if (signal?.aborted) break;
    const { dir, depth } = stack.pop();
    if (depth > maxDepth) continue;
    onDir?.(dir);
    let d = null;
    try {
      d = await fs.promises.opendir(dir);
      let ent;
      while ((ent = await d.read()) !== null) {
        if (signal?.aborted) break;
        if (visited >= maxEntries) {
          skipped.push({ path: path.join(dir, ent.name), reason: 'walk-limit' });
          break;
        }
        visited += 1;
        if (visited % 32 === 0) {
          await yieldAsyncTick(signal);
          if (signal?.aborted) break;
        }
        const nameLower = ent.name.toLowerCase();
        const full = path.join(dir, ent.name);
        if (EXCLUDED_DIR_SEGMENTS.has(nameLower)) {
          skipped.push({ path: full, reason: 'excluded-dir' });
          continue;
        }
        if (AUTH_DIR_SEGMENTS.has(nameLower)) {
          skipped.push({ path: full, reason: 'protected-auth' });
          continue;
        }
        if (ent.isSymbolicLink()) {
          files.push(full);
        } else if (ent.isDirectory()) {
          if (depth < maxDepth) {
            stack.push({ dir: full, depth: depth + 1 });
          } else {
            skipped.push({ path: full, reason: 'max-depth' });
          }
        } else if (ent.isFile()) {
          files.push(full);
        }
      }
    } catch {
      skipped.push({ path: dir, reason: 'read-error' });
    } finally {
      if (d) {
        try {
          await d.close();
        } catch {
          // best-effort close of a directory handle; the scan result is already decided
        }
      }
    }
  }
  files.sort((a, b) => a.localeCompare(b));
  return { files, skipped };
}

export async function discoverBackupTargetsDetailedAsync(opts = {}) {
  const signal = opts?.signal || null;
  const hasExplicitHome = typeof opts?.homeDir === 'string' && opts.homeDir.trim().length > 0;
  const homeDir = hasExplicitHome ? path.resolve(opts.homeDir.trim()) : path.resolve(os.homedir());
  const configDir = resolveBackupConfigDir(opts);
  const storeDir = getBackupStoreDir(opts);
  const allowedRoots = getAllowedBackupRoots(opts);

  const appData =
    typeof opts?.appData === 'string' && opts.appData.trim()
      ? path.resolve(opts.appData.trim())
      : hasExplicitHome
        ? path.join(homeDir, 'AppData', 'Roaming')
        : process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');

  const localAppData =
    typeof opts?.localAppData === 'string' && opts.localAppData.trim()
      ? path.resolve(opts.localAppData.trim())
      : hasExplicitHome
        ? path.join(homeDir, 'AppData', 'Local')
        : process.env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');

  const xdgConfigHome =
    typeof opts?.xdgConfigHome === 'string' && opts.xdgConfigHome.trim()
      ? path.resolve(opts.xdgConfigHome.trim())
      : !hasExplicitHome && !IS_WIN && process.env.XDG_CONFIG_HOME && process.env.XDG_CONFIG_HOME.trim()
        ? path.resolve(process.env.XDG_CONFIG_HOME.trim())
        : path.join(homeDir, '.config');

  const opencodeDirs = [];
  const seenOpenCode = new Set();
  for (const dir of [path.join(xdgConfigHome, 'opencode'), path.join(homeDir, '.config', 'opencode')]) {
    const k = exactFsKey(dir);
    if (!seenOpenCode.has(k)) {
      seenOpenCode.add(k);
      opencodeDirs.push(dir);
    }
  }

  const isReachable = createLocalAncestryCheck();
  const seen = new Set();
  const discovered = [];
  const skipped = [];
  const walkOpts = {
    onDir: opts.onCandidate,
    maxDepth: Number.isFinite(Number(opts.maxWalkDepth)) ? Number(opts.maxWalkDepth) : MAX_DIR_WALK_DEPTH,
    maxEntries: Number.isFinite(Number(opts.maxWalkEntries)) ? Number(opts.maxWalkEntries) : MAX_DIR_WALK_ENTRIES,
    signal,
  };

  let statCount = 0;
  const addFileIfExistsAsync = async (filePath, category, groupDir = null) => {
    if (signal?.aborted || !filePath) return;
    if (isRemoteOrWslUncPath(filePath) || !isReachable(filePath)) return;
    opts.onCandidate?.(path.resolve(filePath));
    statCount += 1;
    if (statCount % 16 === 0) {
      await yieldAsyncTick(signal);
      if (signal?.aborted) return;
    }
    const abs = path.resolve(filePath);
    const key = exactFsKey(abs);
    if (seen.has(key)) return;
    const excl = classifyPathExclusion(abs, { allowedRoots, storeDir });
    if (excl) {
      try {
        await fs.promises.lstat(abs);
        if (excl !== 'backup-store') skipped.push({ path: abs, reason: excl });
      } catch (err) {
        if (!isMissingPathError(err) && excl !== 'backup-store') skipped.push({ path: abs, reason: excl });
      }
      return;
    }
    try {
      const lst = await fs.promises.lstat(abs);
      if (!lst.isFile() && !lst.isSymbolicLink()) return;
    } catch (err) {
      noteInaccessible(skipped, abs, err);
      return;
    }
    seen.add(key);
    discovered.push({ path: abs, category, ...(groupDir ? { groupDir } : {}) });
  };

  const addDirFilesAsync = async (dirPath, category, perChildGroup = false) => {
    if (signal?.aborted || !dirPath) return;
    if (isRemoteOrWslUncPath(dirPath) || !isReachable(dirPath)) return;
    opts.onCandidate?.(path.resolve(dirPath));
    const absDir = path.resolve(dirPath);
    let st;
    try {
      st = await fs.promises.lstat(absDir);
    } catch (err) {
      noteInaccessible(skipped, absDir, err);
      return;
    }
    if (signal?.aborted) return;
    if (st.isSymbolicLink()) {
      skipped.push({ path: absDir, reason: 'symlink-dir' });
      return;
    }
    if (!st.isDirectory()) return;
    if (!isPathWithinAllowedRoots(absDir, allowedRoots)) {
      skipped.push({ path: absDir, reason: 'outside-root' });
      return;
    }

    if (perChildGroup) {
      let d = null;
      try {
        d = await fs.promises.opendir(absDir);
        let ent;
        while ((ent = await d.read()) !== null) {
          if (signal?.aborted) break;
          const childPath = path.join(absDir, ent.name);
          if (ent.isSymbolicLink()) {
            skipped.push({ path: childPath, reason: 'symlink-dir' });
            continue;
          }
          if (ent.isDirectory()) {
            const walked = await walkDirectoryBoundedAsync(childPath, walkOpts);
            if (signal?.aborted) break;
            for (const sk of walked.skipped) skipped.push(sk);
            for (const f of walked.files) {
              await addFileIfExistsAsync(f, category, childPath);
              if (signal?.aborted) break;
            }
          } else if (ent.isFile()) {
            await addFileIfExistsAsync(childPath, category, absDir);
          }
        }
      } catch {
        skipped.push({ path: absDir, reason: 'read-error' });
      } finally {
        if (d) {
          try {
            await d.close();
          } catch {
            // best-effort close of a directory handle; the scan result is already decided
          }
        }
      }
      return;
    }

    const walked = await walkDirectoryBoundedAsync(absDir, walkOpts);
    if (signal?.aborted) return;
    for (const sk of walked.skipped) skipped.push(sk);
    for (const f of walked.files) {
      await addFileIfExistsAsync(f, category, absDir);
      if (signal?.aborted) return;
    }
  };

  // 1. hm config + custom themes
  await addFileIfExistsAsync(path.join(configDir, 'config.json'), 'hm-config');
  await addFileIfExistsAsync(path.join(configDir, 'statusline.json'), 'hm-config');
  await addDirFilesAsync(path.join(configDir, 'themes'), 'hm-themes', false);
  if (signal?.aborted) return { targets: discovered, skipped };

  // 2. Harness configs & global MCP/LSP configs
  const harnessConfigFiles = [
    path.join(homeDir, '.claude.json'),
    path.join(homeDir, '.claude', 'settings.json'),
    path.join(homeDir, '.claude', 'settings.local.json'),
    path.join(homeDir, '.claude', 'keybindings.json'),
    path.join(homeDir, '.codex', 'config.toml'),
    ...codexProfileFiles(opts, 'config.toml'),
    ...opencodeDirs.flatMap((d) => [
      path.join(d, 'opencode.json'),
      path.join(d, 'opencode.jsonc'),
      path.join(d, 'tui.json'),
      path.join(d, 'cli.json'),
    ]),
    path.join(homeDir, '.gemini', 'settings.json'),
    path.join(homeDir, '.gemini', 'antigravity', 'mcp_config.json'),
    path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json'),
    path.join(homeDir, '.gemini', 'antigravity-cli', 'config.json'),
    path.join(homeDir, '.hermes', 'config.yaml'),
    path.join(homeDir, '.hermes', 'config.yml'),
    path.join(homeDir, '.pi', 'agent', 'settings.json'),
    path.join(homeDir, '.cursor', 'mcp.json'),
    path.join(homeDir, '.cursor', 'cli-config.json'),
    path.join(homeDir, '.grok', 'config.json'),
  ];
  harnessConfigFiles.push(...extraHarnessConfigFiles(homeDir, localAppData, IS_WIN));
  if (IS_WIN) {
    harnessConfigFiles.push(path.join(appData, 'Claude', 'claude_desktop_config.json'));
  } else if (process.platform === 'darwin') {
    harnessConfigFiles.push(
      path.join(homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'),
      path.join(xdgConfigHome, 'Claude', 'claude_desktop_config.json'),
      path.join(homeDir, '.config', 'Claude', 'claude_desktop_config.json')
    );
  } else {
    harnessConfigFiles.push(
      path.join(xdgConfigHome, 'Claude', 'claude_desktop_config.json'),
      path.join(homeDir, '.config', 'Claude', 'claude_desktop_config.json')
    );
  }
  for (const f of harnessConfigFiles) {
    await addFileIfExistsAsync(f, 'harness-config');
    if (signal?.aborted) return { targets: discovered, skipped };
  }

  // 3. Global rules & instructions
  const ruleFiles = [
    path.join(homeDir, '.claude', 'CLAUDE.md'),
    path.join(homeDir, '.codex', 'AGENTS.md'),
    ...codexProfileFiles(opts, 'AGENTS.md'),
    path.join(homeDir, '.codex', 'AGENTS.override.md'),
    ...codexProfileFiles(opts, 'AGENTS.override.md'),
    path.join(homeDir, '.agents', 'AGENTS.md'),
    path.join(homeDir, '.gemini', 'GEMINI.md'),
    ...opencodeDirs.map((d) => path.join(d, 'AGENTS.md')),
    path.join(homeDir, '.hermes', 'SOUL.md'),
    path.join(homeDir, '.hermes', 'MEMORY.md'),
    path.join(homeDir, '.hermes', 'USER.md'),
    path.join(homeDir, '.hermes', 'memories', 'SOUL.md'),
    path.join(homeDir, '.hermes', 'memories', 'MEMORY.md'),
    path.join(homeDir, '.hermes', 'memories', 'USER.md'),
    ...extraHarnessRuleFiles(localAppData, IS_WIN),
  ];
  for (const f of ruleFiles) {
    await addFileIfExistsAsync(f, 'rules');
    if (signal?.aborted) return { targets: discovered, skipped };
  }

  // 4. Global hooks, commands, and agent configs
  const hookFiles = [
    path.join(homeDir, '.cursor', 'hooks.json'),
    path.join(homeDir, '.gemini', 'antigravity-cli', 'hooks.json'),
  ];
  for (const f of hookFiles) {
    await addFileIfExistsAsync(f, 'hooks');
    if (signal?.aborted) return { targets: discovered, skipped };
  }
  const hookDirs = [
    path.join(homeDir, '.claude', 'hooks'),
    path.join(homeDir, '.claude', 'commands'),
    path.join(homeDir, '.claude', 'agents'),
    ...opencodeDirs.flatMap((d) => [
      path.join(d, 'commands'),
      path.join(d, 'command'),
      path.join(d, 'agents'),
      path.join(d, 'agent'),
      path.join(d, 'plugins'),
      path.join(d, 'plugin'),
    ]),
    path.join(homeDir, '.gemini', 'commands'),
    path.join(homeDir, '.gemini', 'antigravity-cli', 'hooks'),
    path.join(homeDir, '.gemini', 'antigravity-cli', 'plugins'),
    path.join(homeDir, '.gemini', 'antigravity-cli', 'rules'),
  ];
  for (const d of hookDirs) {
    await addDirFilesAsync(d, 'hooks', false);
    if (signal?.aborted) return { targets: discovered, skipped };
  }

  // 4b. Local scripts referenced by statusline commands (#667)
  for (const f of statuslineScriptTargets(homeDir, hasExplicitHome, opts)) {
    await addFileIfExistsAsync(f, 'statusline');
  }

  // 5. Global skill directories
  const skillRoots = [
    path.join(homeDir, '.agents', 'skills'),
    path.join(homeDir, '.claude', 'skills'),
    path.join(homeDir, '.gemini', 'antigravity', 'skills'),
    path.join(homeDir, '.hermes', 'skills'),
    path.join(homeDir, '.codex', 'skills'),
    ...opencodeDirs.map((d) => path.join(d, 'skills')),
    path.join(homeDir, '.cursor', 'skills'),
  ];
  if (IS_WIN) {
    skillRoots.push(path.join(localAppData, 'hermes', 'skills'));
  }
  for (const root of opts.skipSkills ? [] : skillRoots) {
    await addDirFilesAsync(root, 'skills', true);
    if (signal?.aborted) return { targets: discovered, skipped };
  }

  return { targets: discovered, skipped };
}

export function discoverBackupTargets(opts = {}) {
  return discoverBackupTargetsDetailed(opts).targets;
}

function isAbsolutePathAnyPlatform(p) {
  if (typeof p !== 'string' || !p) return false;
  return path.isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('/') || p.startsWith('\\\\');
}

function validateManifestEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  if (typeof entry.path !== 'string' || !entry.path || !isAbsolutePathAnyPlatform(entry.path)) return false;
  if (entry.kind === 'absent') {
    return isAbsolutePathAnyPlatform(entry.physicalParent) && typeof entry.createdSha256 === 'string' && SHA256_HEX_RE.test(entry.createdSha256);
  }
  if (entry.kind === 'file') {
    return typeof entry.sha256 === 'string' && SHA256_HEX_RE.test(entry.sha256);
  }
  if (entry.kind === 'symlink') {
    return typeof entry.symlinkTarget === 'string';
  }
  return false;
}

function readSnapshotManifestFile(snapshotsDir, fileId) {
  if (!isValidSnapshotId(fileId)) {
    return { ok: false, code: 'EINVAL', error: `Invalid snapshot ID "${String(fileId ?? '')}"` };
  }
  const snapPath = path.join(snapshotsDir, `${fileId}.json`);
  const read = readFileSingleFdForBackup(snapPath, MAX_MANIFEST_BYTES);
  if (read.status !== 'file') {
    return {
      ok: false,
      code: read.reason === 'not-found' ? 'ENOENT' : 'EIO',
      error: read.reason === 'not-found' ? `Snapshot "${fileId}" not found` : `Failed to read snapshot "${fileId}" (${read.reason})`,
    };
  }
  try {
    const parsed = JSON.parse(read.buffer.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || parsed.schema !== BACKUP_SCHEMA_VERSION || !Array.isArray(parsed.entries)) {
      return { ok: false, code: 'ECORRUPT', error: `Snapshot "${fileId}" has an unsupported or corrupt manifest` };
    }
    if (parsed.id !== fileId) {
      return {
        ok: false,
        code: 'ECORRUPT',
        error: `Snapshot manifest ID mismatch: filename "${fileId}" does not match manifest.id "${String(parsed.id ?? '')}"`,
      };
    }
    // Validate every manifest entry before allowing GC or restore to trust this manifest (Round 3 H3)
    for (let i = 0; i < parsed.entries.length; i++) {
      if (!validateManifestEntry(parsed.entries[i])) {
        return {
          ok: false,
          code: 'ECORRUPT',
          error: `Snapshot "${fileId}" has malformed manifest entry at index ${i}`,
        };
      }
    }
    return { ok: true, snapshot: parsed, fileId, filePath: snapPath };
  } catch {
    return { ok: false, code: 'ECORRUPT', error: `Snapshot "${fileId}" contains invalid JSON` };
  }
}

// #557: a store scan or GC step that cannot read or delete a file reports it instead of hiding it.
function noteGcError(errors, filePath, err) {
  if (isMissingPathError(err)) return;
  errors.push({ path: filePath, code: err?.code || 'EIO', error: err?.message || String(err) });
}

function joinGcWarning(warning, gcErrors) {
  if (!gcErrors.length) return warning;
  const first = gcErrors[0];
  const note = `Could not read or delete ${gcErrors.length} backup store file(s) during cleanup (first: ${first.code} ${first.path})`;
  return warning ? `${warning}; ${note}` : note;
}

function scanBlobSizes(blobsDir) {
  const errors = [];
  const sizes = new Map();
  let totalBytes = 0;
  let d = null;
  try {
    d = fs.opendirSync(blobsDir);
    let ent;
    while ((ent = d.readSync()) !== null) {
      if (!ent.name.endsWith('.gz')) continue;
      const sha = ent.name.slice(0, -3);
      if (!SHA256_HEX_RE.test(sha)) continue;
      try {
        const st = fs.lstatSync(path.join(blobsDir, ent.name));
        if (st.isFile() && !st.isSymbolicLink()) {
          sizes.set(sha, st.size);
          totalBytes += st.size;
        }
      } catch (err) {
        noteGcError(errors, path.join(blobsDir, ent.name), err);
      }
    }
  } catch (err) {
    // A missing blobs dir has nothing to scan; any other error is reported.
    noteGcError(errors, blobsDir, err);
  } finally {
    if (d) {
      try {
        d.closeSync();
      } catch {
        // best-effort close of a directory handle; the scan result is already decided
      }
    }
  }
  return { sizes, totalBytes, errors };
}

function loadAllSnapshotsDetailed(snapshotsDir) {
  const records = [];
  const scanErrors = [];
  let d = null;
  try {
    d = fs.opendirSync(snapshotsDir);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { ok: true, records: [], scanErrors: [], dirMissing: true };
    }
    return {
      ok: false,
      records: [],
      scanErrors: [{ path: snapshotsDir, error: err?.message || String(err) }],
      dirMissing: false,
    };
  }

  try {
    let ent;
    while ((ent = d.readSync()) !== null) {
      if (isBackupTempFileName(ent.name)) continue;
      if (!ent.name.endsWith('.json')) continue;
      const fileId = ent.name.slice(0, -5);
      const fullPath = path.join(snapshotsDir, ent.name);
      if (!isValidSnapshotId(fileId)) {
        scanErrors.push({ path: fullPath, error: `Invalid snapshot manifest filename "${ent.name}"` });
        continue;
      }
      const res = readSnapshotManifestFile(snapshotsDir, fileId);
      if (res.ok) {
        records.push({ snapshot: res.snapshot, fileId: res.fileId, filePath: res.filePath });
      } else {
        scanErrors.push({ path: fullPath, error: res.error || 'unreadable manifest' });
      }
    }
  } catch (err) {
    scanErrors.push({ path: snapshotsDir, error: err?.message || String(err) });
  } finally {
    if (d) {
      try {
        d.closeSync();
      } catch {
        // best-effort close of a directory handle; the scan result is already decided
      }
    }
  }

  records.sort((a, b) => {
    const cmp = String(b.snapshot.createdAt || '').localeCompare(String(a.snapshot.createdAt || ''));
    return cmp !== 0 ? cmp : String(b.fileId).localeCompare(String(a.fileId));
  });
  return { ok: scanErrors.length === 0, records, scanErrors, dirMissing: false };
}

async function readFileSingleFdForBackupAsync(filePath, maxBytes = MAX_FILE_BYTES) {
  if (!fs.constants.O_NOFOLLOW) {
    let lst;
    try {
      lst = await fs.promises.lstat(filePath);
    } catch (err) {
      return { status: 'skip', reason: err?.code === 'ENOENT' ? 'not-found' : 'read-error' };
    }
    if (lst.isSymbolicLink()) {
      let target = null;
      try {
        target = await fs.promises.readlink(filePath);
      } catch {
        return { status: 'skip', reason: 'read-error' };
      }
      return {
        status: 'symlink',
        symlinkTarget: target,
        mode: lst.mode & 0o777,
        mtimeMs: Math.trunc(lst.mtimeMs),
      };
    }
    if (!lst.isFile()) {
      return { status: 'skip', reason: 'not-regular-file' };
    }
  }

  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  let fh = null;
  try {
    fh = await fs.promises.open(filePath, openFlags);
    const st = await fh.stat();
    if (!st.isFile()) {
      return { status: 'skip', reason: 'not-regular-file' };
    }
    if (st.size > maxBytes) {
      return { status: 'skip', reason: 'exceeds-size-cap' };
    }
    const targetLen = Math.min(st.size, maxBytes + 1);
    const buf = Buffer.allocUnsafe(targetLen);
    let offset = 0;
    while (offset < targetLen) {
      const { bytesRead } = await fh.read(buf, offset, targetLen - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    if (offset > maxBytes) {
      return { status: 'skip', reason: 'exceeds-size-cap' };
    }
    return {
      status: 'file',
      buffer: offset === buf.length ? buf : buf.subarray(0, offset),
      sizeBytes: offset,
      mode: st.mode & 0o777,
      mtimeMs: Math.trunc(st.mtimeMs),
    };
  } catch (err) {
    if (err?.code === 'ELOOP') {
      try {
        const lst = await fs.promises.lstat(filePath);
        const target = await fs.promises.readlink(filePath);
        return {
          status: 'symlink',
          symlinkTarget: target,
          mode: lst.mode & 0o777,
          mtimeMs: Math.trunc(lst.mtimeMs),
        };
      } catch {
        return { status: 'skip', reason: 'read-error' };
      }
    }
    if (err?.code === 'ENOENT') return { status: 'skip', reason: 'not-found' };
    if (err?.code === 'EISDIR') return { status: 'skip', reason: 'not-regular-file' };
    return { status: 'skip', reason: 'read-error' };
  } finally {
    if (fh !== null) {
      try {
        await fh.close();
      } catch {
        // best-effort close of a read-only handle; the result is already decided
      }
    }
  }
}

async function readSnapshotManifestFileAsync(snapshotsDir, fileId) {
  if (!isValidSnapshotId(fileId)) {
    return { ok: false, code: 'EINVAL', error: `Invalid snapshot ID "${String(fileId ?? '')}"` };
  }
  const snapPath = path.join(snapshotsDir, `${fileId}.json`);
  const read = await readFileSingleFdForBackupAsync(snapPath, MAX_MANIFEST_BYTES);
  if (read.status !== 'file') {
    return {
      ok: false,
      code: read.reason === 'not-found' ? 'ENOENT' : 'EIO',
      error: read.reason === 'not-found' ? `Snapshot "${fileId}" not found` : `Failed to read snapshot "${fileId}" (${read.reason})`,
    };
  }
  try {
    const parsed = JSON.parse(read.buffer.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || parsed.schema !== BACKUP_SCHEMA_VERSION || !Array.isArray(parsed.entries)) {
      return { ok: false, code: 'ECORRUPT', error: `Snapshot "${fileId}" has an unsupported or corrupt manifest` };
    }
    if (parsed.id !== fileId) {
      return {
        ok: false,
        code: 'ECORRUPT',
        error: `Snapshot manifest ID mismatch: filename "${fileId}" does not match manifest.id "${String(parsed.id ?? '')}"`,
      };
    }
    for (let i = 0; i < parsed.entries.length; i++) {
      if (!validateManifestEntry(parsed.entries[i])) {
        return {
          ok: false,
          code: 'ECORRUPT',
          error: `Snapshot "${fileId}" has malformed manifest entry at index ${i}`,
        };
      }
    }
    return { ok: true, snapshot: parsed, fileId, filePath: snapPath };
  } catch {
    return { ok: false, code: 'ECORRUPT', error: `Snapshot "${fileId}" contains invalid JSON` };
  }
}

async function scanBlobSizesAsync(blobsDir, { signal = null } = {}) {
  const errors = [];
  const sizes = new Map();
  let totalBytes = 0;
  let d = null;
  let count = 0;
  try {
    d = await fs.promises.opendir(blobsDir);
    let ent;
    while ((ent = await d.read()) !== null) {
      if (signal?.aborted) break;
      count += 1;
      if (count % 32 === 0) await yieldAsyncTick(signal);
      if (!ent.name.endsWith('.gz')) continue;
      const sha = ent.name.slice(0, -3);
      if (!SHA256_HEX_RE.test(sha)) continue;
      try {
        const st = await fs.promises.lstat(path.join(blobsDir, ent.name));
        if (st.isFile() && !st.isSymbolicLink()) {
          sizes.set(sha, st.size);
          totalBytes += st.size;
        }
      } catch (err) {
        noteGcError(errors, path.join(blobsDir, ent.name), err);
      }
    }
  } catch (err) {
    // A missing blobs dir has nothing to scan; any other error is reported.
    noteGcError(errors, blobsDir, err);
  } finally {
    if (d) {
      try {
        await d.close();
      } catch {
        // best-effort close of a directory handle; the scan result is already decided
      }
    }
  }
  return { sizes, totalBytes, errors };
}

async function loadAllSnapshotsDetailedAsync(snapshotsDir, { signal = null } = {}) {
  const records = [];
  const scanErrors = [];
  let d = null;
  try {
    d = await fs.promises.opendir(snapshotsDir);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { ok: true, records: [], scanErrors: [], dirMissing: true };
    }
    return {
      ok: false,
      records: [],
      scanErrors: [{ path: snapshotsDir, error: err?.message || String(err) }],
      dirMissing: false,
    };
  }

  let count = 0;
  try {
    let ent;
    while ((ent = await d.read()) !== null) {
      if (signal?.aborted) break;
      count += 1;
      if (count % 8 === 0) await yieldAsyncTick(signal);
      if (isBackupTempFileName(ent.name)) continue;
      if (!ent.name.endsWith('.json')) continue;
      const fileId = ent.name.slice(0, -5);
      const fullPath = path.join(snapshotsDir, ent.name);
      if (!isValidSnapshotId(fileId)) {
        scanErrors.push({ path: fullPath, error: `Invalid snapshot manifest filename "${ent.name}"` });
        continue;
      }
      const res = await readSnapshotManifestFileAsync(snapshotsDir, fileId);
      if (res.ok) {
        records.push({ snapshot: res.snapshot, fileId: res.fileId, filePath: res.filePath });
      } else {
        scanErrors.push({ path: fullPath, error: res.error || 'unreadable manifest' });
      }
    }
  } catch (err) {
    scanErrors.push({ path: snapshotsDir, error: err?.message || String(err) });
  } finally {
    if (d) {
      try {
        await d.close();
      } catch {
        // best-effort close of a directory handle; the scan result is already decided
      }
    }
  }

  records.sort((a, b) => {
    const cmp = String(b.snapshot.createdAt || '').localeCompare(String(a.snapshot.createdAt || ''));
    return cmp !== 0 ? cmp : String(b.fileId).localeCompare(String(a.fileId));
  });
  return { ok: scanErrors.length === 0, records, scanErrors, dirMissing: false };
}

function gcUnreferencedBlobs(blobsDir, survivingRecords) {
  const errors = [];
  const referenced = new Set();
  for (const rec of survivingRecords) {
    const snap = rec.snapshot || rec;
    for (const entry of snap.entries || []) {
      if (entry?.kind === 'file' && typeof entry.sha256 === 'string' && SHA256_HEX_RE.test(entry.sha256)) {
        referenced.add(entry.sha256);
      }
    }
  }

  let removedBlobs = 0;
  let freedBytes = 0;
  let remainingBytes = 0;
  let d = null;
  try {
    d = fs.opendirSync(blobsDir);
    let ent;
    while ((ent = d.readSync()) !== null) {
      const full = path.join(blobsDir, ent.name);
      if (ent.name.endsWith('.gz')) {
        const sha = ent.name.slice(0, -3);
        // Restrict GC strictly to store-owned <64-hex-sha256>.gz blobs (Round 3 H6)
        if (!SHA256_HEX_RE.test(sha)) continue;
        try {
          const st = fs.lstatSync(full);
          if (!st.isFile() || st.isSymbolicLink()) continue;
          if (!referenced.has(sha)) {
            fs.unlinkSync(full);
            removedBlobs += 1;
            freedBytes += st.size;
          } else {
            remainingBytes += st.size;
          }
        } catch (err) {
          noteGcError(errors, full, err);
        }
      } else if (isBackupTempFileName(ent.name)) {
        try {
          const st = fs.lstatSync(full);
          if (st.isFile() && Date.now() - st.mtimeMs > 5 * 60_000) {
            fs.unlinkSync(full);
          }
        } catch (err) {
          noteGcError(errors, full, err);
        }
      }
    }
  } catch (err) {
    // A missing blobs dir has nothing to scan; any other error is reported.
    noteGcError(errors, blobsDir, err);
  } finally {
    if (d) {
      try {
        d.closeSync();
      } catch {
        // best-effort close of a directory handle; the scan result is already decided
      }
    }
  }
  return { removedBlobs, freedBytes, remainingBytes, errors };
}

const KEEP_PRE_OP_SNAPSHOTS = 20;
const KEEP_DAILY_SNAPSHOTS = 14;
const KEEP_WEEKLY_SNAPSHOTS = 8;
const PERIODIC_TRIGGER = 'auto:periodic';
const DAY_MS = 86_400_000;

/**
 * Unpinned automatic snapshots that fall outside the tiers (#259): newest 20 pre-mutation,
 * plus the newest periodic snapshot of each of 14 days and then of 8 further weeks.
 * `records` is newest-first.
 */
const PARTIAL_CAPTURE_REASONS = new Set([
  'read-error',
  'not-found',
  'store-cap',
  'walk-limit',
  'max-depth',
  'exceeds-dir-cap',
  'exceeds-size-cap',
  'outside-root', // e.g. a Codex profile that moved outside the allowed roots
]);

function markLostPaths(expected, entries, skipped) {
  if (!Array.isArray(expected)) return;
  const captured = new Map(entries.map((e) => [exactFsKey(e.path), e.kind]));
  const reasons = new Map(skipped.map((s) => [exactFsKey(s.path), s.reason]));
  for (const { path: p, kind, unread } of expected) {
    const key = exactFsKey(p);
    const reason = reasons.get(key);
    // A file that turned into a link was stored without its bytes.
    if (captured.get(key) === kind || PARTIAL_CAPTURE_REASONS.has(reason)) continue;
    if (unread && reason === 'binary') continue;
    // Any other reason means the file was replaced after the scan, e.g. by a refused link.
    skipped.push({ path: p, reason: 'not-found' });
  }
}

function selectTierExcessIds(records, includeManual) {
  const excess = new Set();
  const tiersByScope = new Map(); // profiles sharing one store each keep their own history
  let preOp = 0;
  let manual = 0;
  for (const rec of records) {
    const { trigger, createdAt, pinned } = rec.snapshot;
    if (pinned === true) continue;
    if (trigger === 'manual') {
      if (includeManual && ++manual > MAX_SNAPSHOTS) excess.add(rec.fileId);
      continue;
    }
    if (trigger !== PERIODIC_TRIGGER) {
      if (++preOp > KEEP_PRE_OP_SNAPSHOTS) excess.add(rec.fileId);
      continue;
    }
    const scope = rec.snapshot.scope || '';
    if (!tiersByScope.has(scope)) tiersByScope.set(scope, { days: new Map(), weeks: new Set() });
    const { days, weeks } = tiersByScope.get(scope);
    const day = Math.floor((Date.parse(createdAt) || 0) / DAY_MS);
    const week = Math.floor((day + 3) / 7); // Monday-based
    const skipped = Array.isArray(rec.snapshot.skipped) ? rec.snapshot.skipped : [];
    const complete = !skipped.some((s) => PARTIAL_CAPTURE_REASONS.has(s?.reason));
    if (days.has(day)) {
      // A newer partial capture never displaces that day's newest complete one.
      if (complete && days.get(day) === false) days.set(day, true);
      else excess.add(rec.fileId);
    } else if (days.size < KEEP_DAILY_SNAPSHOTS) {
      days.set(day, complete);
    } else if (!weeks.has(week) && weeks.size < KEEP_WEEKLY_SNAPSHOTS) {
      weeks.add(week);
      days.set(day, complete);
    } else {
      excess.add(rec.fileId);
    }
  }
  return excess;
}

/**
 * Next snapshot to prune, or null. Pinned snapshots are never chosen; `manual` ones only with
 * `includeManual`. Tier excess goes first, then (while over the count/size cap) the oldest eligible.
 */
function createRetentionPicker(records, opts, { keepIds, failedIds, referencedBytes }) {
  const includeManual = opts.includeManual === true;
  const maxSnapshots =
    Number.isFinite(Number(opts.maxSnapshots)) && Number(opts.maxSnapshots) >= 1
      ? Math.floor(Number(opts.maxSnapshots))
      : Infinity;
  const maxStoreBytes =
    Number.isFinite(Number(opts.maxStoreBytes)) && Number(opts.maxStoreBytes) > 0
      ? Math.floor(Number(opts.maxStoreBytes))
      : MAX_STORE_BYTES;
  const tierExcess = selectTierExcessIds(records, includeManual);
  return (list) => {
    const eligible = list.filter(
      (r) =>
        !keepIds.has(r.fileId) &&
        !failedIds.has(r.fileId) &&
        r.snapshot.pinned !== true &&
        (includeManual || r.snapshot.trigger !== 'manual')
    );
    if (eligible.length === 0) return null;
    const excess = eligible.findLast((r) => tierExcess.has(r.fileId));
    if (excess) return excess;
    if (list.length <= maxSnapshots && !(list.length > 1 && referencedBytes(list) > maxStoreBytes)) return null;
    return eligible.findLast((r) => r.snapshot.trigger !== 'manual') || eligible[eligible.length - 1];
  };
}

/** Remove temp files orphaned by a crashed writer. Caller holds the store lock. Returns cleanup errors. */
function sweepStaleManifestTemps({ storeDir, snapshotsDir }) {
  const errors = [];
  for (const dir of [storeDir, snapshotsDir]) {
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch (err) {
      noteGcError(errors, dir, err);
    }
    for (const name of names) {
      if (!isBackupTempFileName(name)) continue;
      try {
        const full = path.join(dir, name);
        const st = fs.lstatSync(full);
        if (st.isFile() && Date.now() - st.mtimeMs > 5 * 60_000) fs.unlinkSync(full);
      } catch (err) {
        noteGcError(errors, path.join(dir, name), err);
      }
    }
  }
  return errors;
}

function pruneBackupStoreUnlocked(dirs, opts = {}) {
  const { storeDir, blobsDir, snapshotsDir } = dirs;
  const pinnedIds = new Set();
  if (typeof opts.keepSnapshotId === 'string' && opts.keepSnapshotId) pinnedIds.add(opts.keepSnapshotId);
  if (Array.isArray(opts.keepSnapshotIds)) {
    for (const pid of opts.keepSnapshotIds) {
      if (typeof pid === 'string' && pid) pinnedIds.add(pid);
    }
  }

  if (!dirs.exists) {
    return {
      ok: true,
      storeDir,
      prunedSnapshots: [],
      removedBlobs: 0,
      freedBytes: 0,
      remainingSnapshots: 0,
      totalBlobBytes: 0,
      gcSkipped: false,
      scanErrors: [],
      unlinkErrors: [],
    };
  }

  const loaded = loadAllSnapshotsDetailed(snapshotsDir);
  if (!loaded.ok) {
    const { totalBytes } = scanBlobSizes(blobsDir);
    return {
      ok: false,
      code: 'ESCANINCOMPLETE',
      error: `Refused to run blob GC: ${loaded.scanErrors.length} snapshot manifest(s) could not be read cleanly`,
      storeDir,
      prunedSnapshots: [],
      removedBlobs: 0,
      freedBytes: 0,
      remainingSnapshots: loaded.records.length,
      totalBlobBytes: totalBytes,
      gcSkipped: true,
      scanErrors: loaded.scanErrors,
      unlinkErrors: [],
    };
  }

  let records = loaded.records.slice();
  const { sizes: blobSizes, errors: blobScanErrors } = scanBlobSizes(blobsDir);

  const calcReferencedBytes = (list) => {
    const seen = new Set();
    let total = 0;
    for (const rec of list) {
      for (const e of rec.snapshot.entries || []) {
        if (e?.kind === 'file' && e.sha256 && !seen.has(e.sha256)) {
          seen.add(e.sha256);
          total += blobSizes.get(e.sha256) || 0;
        }
      }
    }
    return total;
  };

  const sweepErrors = sweepStaleManifestTemps(dirs);
  const failedUnlinkIds = new Set();
  const pickPruneCandidate = createRetentionPicker(records, opts, {
    keepIds: pinnedIds,
    failedIds: failedUnlinkIds,
    referencedBytes: calcReferencedBytes,
  });

  const prunedSnapshots = [];
  const unlinkErrors = [];
  while (true) {
    const victim = pickPruneCandidate(records);
    if (!victim) break;
    let unlinked = false;
    try {
      const st = fs.lstatSync(victim.filePath);
      if (st.isFile() && !st.isSymbolicLink()) {
        fs.unlinkSync(victim.filePath);
        unlinked = true;
      } else {
        unlinkErrors.push({ id: victim.fileId, path: victim.filePath, error: 'Refused to unlink non-file or symlink manifest' });
        failedUnlinkIds.add(victim.fileId);
      }
    } catch (err) {
      if (err?.code === 'ENOENT') {
        unlinked = true;
      } else {
        unlinkErrors.push({ id: victim.fileId, path: victim.filePath, error: err?.message || String(err) });
        failedUnlinkIds.add(victim.fileId);
      }
    }
    if (unlinked) {
      prunedSnapshots.push(victim.fileId);
      records = records.filter((r) => r.fileId !== victim.fileId);
    }
  }

  const gc = gcUnreferencedBlobs(blobsDir, records);
  const budget = Number(opts.maxStoreBytes) > 0 ? Number(opts.maxStoreBytes) : MAX_STORE_BYTES;
  // A blob the size scan could not read also skews retention, so it is reported with GC failures.
  const gcErrors = [...blobScanErrors, ...sweepErrors, ...gc.errors];
  const warning = joinGcWarning(
    gc.remainingBytes > budget
      ? `Backup store (${gc.remainingBytes} bytes) exceeds ${budget} bytes; only protected snapshots remain`
      : '',
    gcErrors
  );
  return {
    ...(warning ? { warning } : {}),
    ok: unlinkErrors.length === 0,
    ...(unlinkErrors.length > 0
      ? { code: 'EIO', error: `Failed to delete ${unlinkErrors.length} snapshot manifest(s) during prune` }
      : {}),
    storeDir,
    prunedSnapshots,
    removedBlobs: gc.removedBlobs,
    freedBytes: gc.freedBytes,
    remainingSnapshots: records.length,
    totalBlobBytes: gc.remainingBytes,
    gcSkipped: false,
    scanErrors: [],
    unlinkErrors,
    gcErrors,
  };
}

async function gcUnreferencedBlobsAsync(blobsDir, survivingRecords, { signal = null } = {}) {
  const errors = [];
  const referenced = new Set();
  for (const rec of survivingRecords) {
    const snap = rec.snapshot || rec;
    for (const entry of snap.entries || []) {
      if (entry?.kind === 'file' && typeof entry.sha256 === 'string' && SHA256_HEX_RE.test(entry.sha256)) {
        referenced.add(entry.sha256);
      }
    }
  }

  let removedBlobs = 0;
  let freedBytes = 0;
  let remainingBytes = 0;
  let d = null;
  let count = 0;
  try {
    d = await fs.promises.opendir(blobsDir);
    let ent;
    while ((ent = await d.read()) !== null) {
      count += 1;
      if (count % 32 === 0) await yieldAsyncTick(signal);
      const full = path.join(blobsDir, ent.name);
      if (ent.name.endsWith('.gz')) {
        const sha = ent.name.slice(0, -3);
        if (!SHA256_HEX_RE.test(sha)) continue;
        try {
          const st = await fs.promises.lstat(full);
          if (!st.isFile() || st.isSymbolicLink()) continue;
          if (!referenced.has(sha)) {
            await fs.promises.unlink(full);
            removedBlobs += 1;
            freedBytes += st.size;
          } else {
            remainingBytes += st.size;
          }
        } catch (err) {
          noteGcError(errors, full, err);
        }
      } else if (isBackupTempFileName(ent.name)) {
        try {
          const st = await fs.promises.lstat(full);
          if (st.isFile() && Date.now() - st.mtimeMs > 5 * 60_000) {
            await fs.promises.unlink(full);
          }
        } catch (err) {
          noteGcError(errors, full, err);
        }
      }
    }
  } catch (err) {
    // A missing blobs dir has nothing to scan; any other error is reported.
    noteGcError(errors, blobsDir, err);
  } finally {
    if (d) {
      try {
        await d.close();
      } catch {
        // best-effort close of a directory handle; the scan result is already decided
      }
    }
  }
  return { removedBlobs, freedBytes, remainingBytes, errors };
}

async function pruneBackupStoreUnlockedAsync(dirs, opts = {}) {
  const { storeDir, blobsDir, snapshotsDir } = dirs;
  const pinnedIds = new Set();
  if (typeof opts.keepSnapshotId === 'string' && opts.keepSnapshotId) pinnedIds.add(opts.keepSnapshotId);
  if (Array.isArray(opts.keepSnapshotIds)) {
    for (const pid of opts.keepSnapshotIds) {
      if (typeof pid === 'string' && pid) pinnedIds.add(pid);
    }
  }

  if (!dirs.exists) {
    return {
      ok: true,
      storeDir,
      prunedSnapshots: [],
      removedBlobs: 0,
      freedBytes: 0,
      remainingSnapshots: 0,
      totalBlobBytes: 0,
      gcSkipped: false,
      scanErrors: [],
      unlinkErrors: [],
    };
  }

  // Retention prune runs after the manifest is published, so pass signal: null so it finishes cleanly.
  const [loaded, blobScan] = await Promise.all([
    loadAllSnapshotsDetailedAsync(snapshotsDir),
    scanBlobSizesAsync(blobsDir),
  ]);
  if (!loaded.ok) {
    return {
      ok: false,
      code: 'ESCANINCOMPLETE',
      error: `Refused to run blob GC: ${loaded.scanErrors.length} snapshot manifest(s) could not be read cleanly`,
      storeDir,
      prunedSnapshots: [],
      removedBlobs: 0,
      freedBytes: 0,
      remainingSnapshots: loaded.records.length,
      totalBlobBytes: blobScan.totalBytes,
      gcSkipped: true,
      scanErrors: loaded.scanErrors,
      unlinkErrors: [],
    };
  }

  let records = loaded.records.slice();
  const blobSizes = blobScan.sizes;
  const blobScanErrors = blobScan.errors;

  const calcReferencedBytes = (list) => {
    const seen = new Set();
    let total = 0;
    for (const rec of list) {
      for (const e of rec.snapshot.entries || []) {
        if (e?.kind === 'file' && e.sha256 && !seen.has(e.sha256)) {
          seen.add(e.sha256);
          total += blobSizes.get(e.sha256) || 0;
        }
      }
    }
    return total;
  };

  const sweepErrors = sweepStaleManifestTemps(dirs);
  const failedUnlinkIds = new Set();
  const pickPruneCandidate = createRetentionPicker(records, opts, {
    keepIds: pinnedIds,
    failedIds: failedUnlinkIds,
    referencedBytes: calcReferencedBytes,
  });

  const prunedSnapshots = [];
  const unlinkErrors = [];
  while (true) {
    const victim = pickPruneCandidate(records);
    if (!victim) break;
    let unlinked = false;
    try {
      const st = await fs.promises.lstat(victim.filePath);
      if (st.isFile() && !st.isSymbolicLink()) {
        await fs.promises.unlink(victim.filePath);
        unlinked = true;
      } else {
        unlinkErrors.push({ id: victim.fileId, path: victim.filePath, error: 'Refused to unlink non-file or symlink manifest' });
        failedUnlinkIds.add(victim.fileId);
      }
    } catch (err) {
      if (err?.code === 'ENOENT') {
        unlinked = true;
      } else {
        unlinkErrors.push({ id: victim.fileId, path: victim.filePath, error: err?.message || String(err) });
        failedUnlinkIds.add(victim.fileId);
      }
    }
    if (unlinked) {
      prunedSnapshots.push(victim.fileId);
      records = records.filter((r) => r.fileId !== victim.fileId);
    }
    await yieldAsyncTick(null);
  }

  const gc = await gcUnreferencedBlobsAsync(blobsDir, records);
  const budget = Number(opts.maxStoreBytes) > 0 ? Number(opts.maxStoreBytes) : MAX_STORE_BYTES;
  // A blob the size scan could not read also skews retention, so it is reported with GC failures.
  const gcErrors = [...blobScanErrors, ...sweepErrors, ...gc.errors];
  const warning = joinGcWarning(
    gc.remainingBytes > budget
      ? `Backup store (${gc.remainingBytes} bytes) exceeds ${budget} bytes; only protected snapshots remain`
      : '',
    gcErrors
  );
  return {
    ...(warning ? { warning } : {}),
    ok: unlinkErrors.length === 0,
    ...(unlinkErrors.length > 0
      ? { code: 'EIO', error: `Failed to delete ${unlinkErrors.length} snapshot manifest(s) during prune` }
      : {}),
    storeDir,
    prunedSnapshots,
    removedBlobs: gc.removedBlobs,
    freedBytes: gc.freedBytes,
    remainingSnapshots: records.length,
    totalBlobBytes: gc.remainingBytes,
    gcSkipped: false,
    scanErrors: [],
    unlinkErrors,
    gcErrors,
  };
}

export function pruneBackupStore(opts = {}) {
  const storeDir = getBackupStoreDir(opts);
  return withBackupStoreLock(storeDir, (dirs) => pruneBackupStoreUnlocked(dirs, opts), {
    create: false,
    hasExplicitStoreOverride: hasExplicitBackupStoreOverride(opts),
    lockTimeoutMs: opts.lockTimeoutMs,
    staleLockMs: opts.staleLockMs,
  });
}

function createBackupSnapshotUnlocked(dirs, opts = {}, recoveryLinks = []) {
  const { storeDir, blobsDir, snapshotsDir } = dirs;
  const triggerRaw = typeof opts.trigger === 'string' && opts.trigger.trim() ? opts.trigger.trim() : 'manual';
  const trigger =
    triggerRaw === 'manual' || triggerRaw === 'pre-restore' || triggerRaw.startsWith('auto:')
      ? triggerRaw
      : 'manual';
  const note =
    typeof opts.note === 'string'
      ? opts.note.replace(/[\r\n\x00-\x1f\x7f]+/g, ' ').trim().slice(0, MAX_NOTE_LENGTH)
      : '';
  const maxFileBytes =
    Number.isFinite(Number(opts.maxFileBytes)) && Number(opts.maxFileBytes) > 0
      ? Math.floor(Number(opts.maxFileBytes))
      : MAX_FILE_BYTES;
  const maxSkillDirBytes =
    Number.isFinite(Number(opts.maxSkillDirBytes)) && Number(opts.maxSkillDirBytes) > 0
      ? Math.floor(Number(opts.maxSkillDirBytes))
      : MAX_SKILL_DIR_BYTES;
  const maxStoreBytes =
    Number.isFinite(Number(opts.maxStoreBytes)) && Number(opts.maxStoreBytes) > 0
      ? Math.floor(Number(opts.maxStoreBytes))
      : MAX_STORE_BYTES;
  const maxManifestBytes =
    Number.isFinite(Number(opts.maxManifestBytes)) && Number(opts.maxManifestBytes) > 0
      ? Math.floor(Number(opts.maxManifestBytes))
      : MAX_MANIFEST_BYTES;
  const stopAtStoreCap = opts.stopAtStoreCap === true;
  const snapshotBudgetBytes =
    Number.isFinite(Number(opts.maxSnapshotCompressedBytes)) && Number(opts.maxSnapshotCompressedBytes) > 0
      ? Math.min(maxStoreBytes, Math.floor(Number(opts.maxSnapshotCompressedBytes)))
      : maxStoreBytes;
  const maxSnapshotEntries =
    Number.isFinite(Number(opts.maxSnapshotEntries)) && Number(opts.maxSnapshotEntries) > 0
      ? Math.floor(Number(opts.maxSnapshotEntries))
      : stopAtStoreCap
        ? MAX_AUTO_SNAPSHOT_ENTRIES
        : Infinity;

  const allowedRoots = getAllowedBackupRoots(opts);

  const entries = [...recoveryLinks];
  const candidateQueue = [];
  const skipped = [];
  if (Array.isArray(opts.targets)) {
    for (const rawTarget of opts.targets) {
      if (typeof rawTarget !== 'string' || !rawTarget) continue;
      if (isRemoteOrWslUncPath(rawTarget)) {
        skipped.push({ path: rawTarget, reason: 'outside-root' });
        continue;
      }
      const abs = path.resolve(rawTarget);
      const earlyExcl = classifyPathExclusion(abs, { allowedRoots, storeDir });
      if (earlyExcl) {
        skipped.push({ path: abs, reason: earlyExcl });
        continue;
      }
      let lst;
      try {
        lst = fs.lstatSync(abs);
      } catch (err) {
        const receipt = creationReceipt(opts, trigger, abs, err, resolveClosestPhysicalPath);
        if (receipt) entries.push(receipt);
        else skipped.push({ path: abs, reason: err?.code === 'ENOENT' ? 'not-found' : 'read-error' });
        continue;
      }
      if (lst.isDirectory() && opts.fileTargets?.includes(rawTarget)) {
        skipped.push({ path: abs, reason: 'not-regular-file' });
        continue;
      }
      if (lst.isDirectory() && !lst.isSymbolicLink()) {
        const walked = walkDirectoryBounded(abs);
        for (const sk of walked.skipped) skipped.push(sk);
        for (const f of walked.files) {
          candidateQueue.push({ path: f, groupDir: abs });
        }
      } else {
        candidateQueue.push({ path: abs, groupDir: null });
      }
    }
  } else {
    const discovery = discoverBackupTargetsDetailed(opts);
    for (const sk of discovery.skipped) skipped.push(sk);
    for (const d of discovery.targets) {
      candidateQueue.push({ path: d.path, groupDir: d.groupDir || null, category: d.category || null });
    }
  }

  const seenPaths = new Set();
  const groupBytes = new Map();
  const uniqueBlobSizes = new Map();
  const stagedNewBlobPaths = [];
  let deduplicatedCount = 0;
  let newBlobCount = 0;
  let totalRawBytes = 0;
  let snapshotCompressedBytes = 0;
  let budgetExhausted = false;

  const cleanupStagedBlobs = () => {
    for (const bp of stagedNewBlobPaths) {
      try {
        const lst = fs.lstatSync(bp);
        if (lst.isFile() && !lst.isSymbolicLink()) {
          fs.unlinkSync(bp);
        }
      } catch {
        // rollback of our own staged blob; one left behind is unreferenced and the next prune removes it
      }
    }
  };

  try {
    for (const item of candidateQueue) {
      const absPath = path.resolve(item.path);
      const normKey = exactFsKey(absPath);
      if (seenPaths.has(normKey)) continue;
      seenPaths.add(normKey);

      if (stopAtStoreCap && (budgetExhausted || entries.length >= maxSnapshotEntries)) {
        budgetExhausted = true;
        skipped.push({ path: absPath, reason: 'store-cap' });
        continue;
      }

      const excludedReason = classifyPathExclusion(absPath, { allowedRoots, storeDir });
      if (excludedReason) {
        skipped.push({ path: absPath, reason: excludedReason });
        continue;
      }

      const read = readFileSingleFdForBackup(absPath, maxFileBytes);
      if (read.status === 'skip') {
        skipped.push({ path: absPath, reason: read.reason });
        continue;
      }

      if (read.status === 'symlink') {
        const rawTarget = read.symlinkTarget;
        const resolvedLinkTarget = path.isAbsolute(rawTarget)
          ? path.resolve(rawTarget)
          : path.resolve(path.dirname(absPath), rawTarget);
        if (isProtectedBackupAuthPath(resolvedLinkTarget)) {
          skipped.push({ path: absPath, reason: 'protected-auth' });
          continue;
        }
        if (!isPathWithinAllowedRoots(resolvedLinkTarget, allowedRoots)) {
          skipped.push({ path: absPath, reason: 'outside-root' });
          continue;
        }
        if (trigger === `auto:${DANGLING_BACKUP_ACTION}` && (
          !safeDanglingTarget(absPath, rawTarget, allowedRoots) ||
          classifyPathExclusion(resolvedLinkTarget, { allowedRoots, storeDir })
        )) {
          skipped.push({ path: absPath, reason: 'unsafe-link-target' });
          continue;
        }
        entries.push({
          path: absPath,
          kind: 'symlink',
          sha256: null,
          sizeBytes: 0,
          mode: read.mode,
          mtimeMs: read.mtimeMs,
          symlinkTarget: rawTarget,
          ...(IS_WIN && trigger === `auto:${DANGLING_BACKUP_ACTION}` ? { restoreLinkType: windowsBackupLinkType(absPath) } : {}),
        });
        continue;
      }

      if (isBinaryBuffer(read.buffer)) {
        skipped.push({ path: absPath, reason: 'binary' });
        continue;
      }

      if (item.groupDir) {
        const gKey = exactFsKey(item.groupDir);
        const curBytes = groupBytes.get(gKey) || 0;
        if (curBytes + read.sizeBytes > maxSkillDirBytes) {
          skipped.push({ path: absPath, reason: 'exceeds-dir-cap' });
          continue;
        }
        groupBytes.set(gKey, curBytes + read.sizeBytes);
      }

      // Enforce store budget incrementally while staging (Finding #11)
      const shaPre = crypto.createHash('sha256').update(read.buffer).digest('hex');
      const alreadyCounted = uniqueBlobSizes.has(shaPre);
      const remainingBudgetBytes = alreadyCounted
        ? Infinity
        : Math.max(0, snapshotBudgetBytes - snapshotCompressedBytes);

      const blobRes = writeBlobAtomic(storeDir, blobsDir, read.buffer, { remainingBudgetBytes });
      if (!blobRes.ok && blobRes.code === 'ESTORECAP') {
        if (stopAtStoreCap) {
          budgetExhausted = true;
          skipped.push({ path: absPath, reason: 'store-cap' });
          continue;
        }
        cleanupStagedBlobs();
        return {
          ok: false,
          code: 'ESTORECAP',
          error: `Snapshot compressed size exceeds maximum store limit (${maxStoreBytes} bytes); existing backup history was preserved.`,
        };
      }
      if (blobRes.createdNew) {
        stagedNewBlobPaths.push(blobRes.blobPath);
      }
      if (!alreadyCounted) {
        uniqueBlobSizes.set(blobRes.sha256, blobRes.compressedBytes);
        snapshotCompressedBytes += blobRes.compressedBytes;
      }
      if (blobRes.deduplicated) deduplicatedCount += 1;
      else newBlobCount += 1;
      totalRawBytes += read.sizeBytes;

      entries.push({
        path: absPath,
        kind: 'file',
        sha256: blobRes.sha256,
        sizeBytes: read.sizeBytes,
        mode: read.mode,
        mtimeMs: read.mtimeMs,
        // Discovery category (e.g. `statusline`, `harness-config`) for structured restore/export (#664, #667).
        ...(item.category ? { category: item.category } : {}),
      });
    }

    if (snapshotCompressedBytes > maxStoreBytes) {
      cleanupStagedBlobs();
      return {
        ok: false,
        code: 'ESTORECAP',
        error: `Snapshot compressed size (${snapshotCompressedBytes} bytes) exceeds maximum store limit (${maxStoreBytes} bytes); existing backup history was preserved.`,
      };
    }

    if (stopAtStoreCap && entries.length === 0) {
      cleanupStagedBlobs();
      return {
        ok: true,
        snapshot: null,
        storeDir,
        deduplicatedCount: 0,
        newBlobCount: 0,
        totalRawBytes: 0,
        snapshotCompressedBytes: 0,
        pruned: null,
        storeCapExhausted: true,
        skipped,
      };
    }

    // A skipped link counts too: removing it would lose the only record of its target. The caller may
    // exempt a link that leaves the allowed roots, when it reports that removal itself.
    const incomplete = opts.requireComplete
      ? skipped.filter((s) => !(s.reason === 'outside-root' && opts.droppableLinks?.includes(s.path)))
      : [];
    if (incomplete.length > 0) {
      // Before publishing, so a refused backup never costs an older snapshot its retention slot.
      cleanupStagedBlobs();
      return {
        ok: false,
        code: 'EPREBACKUP',
        error: `backup skipped ${incomplete.length} file(s): ${incomplete[0].path} (${incomplete[0].reason})`,
        skipped,
      };
    }

    if (Array.isArray(opts.requiredPaths) && opts.requiredPaths.length > 0) {
      const capturedFileKeys = new Set(
        entries.filter((e) => e?.kind === 'file' && typeof e.sha256 === 'string').map((e) => exactFsKey(e.path))
      );
      const uncaptured = opts.requiredPaths.filter((p) => !capturedFileKeys.has(exactFsKey(p)));
      if (uncaptured.length > 0) {
        // Abort BEFORE publishing manifest & clean up staged blobs so no orphan snapshot accumulates (Round 3 M10)
        cleanupStagedBlobs();
        const skipReasons = new Map(skipped.map((s) => [exactFsKey(s.path), s.reason]));
        const details = uncaptured
          .map((p) => `${p} (${skipReasons.get(exactFsKey(p)) || 'not captured'})`)
          .join(', ');
        return {
          ok: false,
          code: 'EPREBACKUP',
          error: `Pre-restore safety snapshot could not capture existing live file(s): ${details}`,
          missingPaths: uncaptured,
          skipped,
        };
      }
    }

    // Before retention sees the manifest: a file that vanished since the caller's scan makes it partial.
    markLostPaths(opts.expectedPaths, entries, skipped);

    const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
    const id = generateSnapshotId(nowMs);
    const snapshot = {
      schema: BACKUP_SCHEMA_VERSION,
      exactPaths: true,
      id,
      createdAt: new Date(nowMs).toISOString(),
      trigger,
      ...(typeof opts.scope === 'string' && opts.scope ? { scope: opts.scope } : {}),
      note,
      platform: process.platform,
      hmVersion: getAppVersion(),
      entries,
      skipped,
    };

    const manifestPayload = JSON.stringify(snapshot, null, 2) + '\n';
    if (Buffer.byteLength(manifestPayload, 'utf8') > maxManifestBytes) {
      cleanupStagedBlobs();
      return {
        ok: false,
        code: 'EMANIFESTSIZE',
        error: `Snapshot manifest (${Buffer.byteLength(manifestPayload, 'utf8')} bytes) exceeds maximum size limit (${maxManifestBytes} bytes).`,
      };
    }

    const snapPath = path.join(snapshotsDir, `${id}.json`);
    writeFileAtomicSecure(snapPath, manifestPayload, 0o600);

    let pruned = null;
    let retentionWarning = null;
    if (!opts.skipPrune) {
      // The manifest is published: a retention failure must not reach the blob cleanup below.
      try {
        pruned = pruneBackupStoreUnlocked(dirs, {
          ...opts,
          keepSnapshotId: id,
          keepSnapshotIds: opts.keepSnapshotIds,
        });
      } catch (err) {
        pruned = { ok: false, error: err?.message || String(err) };
      }
      if (pruned && !pruned.ok) {
        retentionWarning = pruned.error || 'Retention prune could not complete cleanly';
      } else if (pruned?.warning) {
        retentionWarning = pruned.warning;
      }
    }

    return {
      ok: true,
      snapshot,
      storeDir,
      deduplicatedCount,
      newBlobCount,
      totalRawBytes,
      snapshotCompressedBytes,
      pruned,
      ...(budgetExhausted ? { storeCapExhausted: true } : {}),
      ...(retentionWarning ? { retentionWarning, pruneError: retentionWarning } : {}),
    };
  } catch (err) {
    cleanupStagedBlobs();
    return {
      ok: false,
      code: err?.code || 'EIO',
      error: err?.message || String(err),
    };
  }
}

/**
 * @feature backup-store
 * @boundary Captures an atomic content-addressable snapshot of eligible local configs under a store lock while excluding protected auth/credential files.
 */
export function createBackupSnapshot(opts = {}) {
  const storeDir = getBackupStoreDir(opts);
  return withBackupStoreLock(storeDir, (dirs) => createBackupSnapshotUnlocked(dirs, opts), {
    create: true,
    hasExplicitStoreOverride: hasExplicitBackupStoreOverride(opts),
    lockTimeoutMs: opts.lockTimeoutMs,
    staleLockMs: opts.staleLockMs,
  });
}

async function createBackupSnapshotUnlockedAsync(dirs, opts = {}, recoveryLinks = []) {
  const { storeDir, blobsDir, snapshotsDir } = dirs;
  const signal = opts.signal || null;
  if (signal?.aborted) {
    return { ok: false, code: 'EABORTED', error: 'Backup operation cancelled' };
  }
  const triggerRaw = typeof opts.trigger === 'string' && opts.trigger.trim() ? opts.trigger.trim() : 'manual';
  const trigger =
    triggerRaw === 'manual' || triggerRaw === 'pre-restore' || triggerRaw.startsWith('auto:')
      ? triggerRaw
      : 'manual';
  const note =
    typeof opts.note === 'string'
      ? opts.note.replace(/[\r\n\x00-\x1f\x7f]+/g, ' ').trim().slice(0, MAX_NOTE_LENGTH)
      : '';
  const maxFileBytes =
    Number.isFinite(Number(opts.maxFileBytes)) && Number(opts.maxFileBytes) > 0
      ? Math.floor(Number(opts.maxFileBytes))
      : MAX_FILE_BYTES;
  const maxSkillDirBytes =
    Number.isFinite(Number(opts.maxSkillDirBytes)) && Number(opts.maxSkillDirBytes) > 0
      ? Math.floor(Number(opts.maxSkillDirBytes))
      : MAX_SKILL_DIR_BYTES;
  const maxStoreBytes =
    Number.isFinite(Number(opts.maxStoreBytes)) && Number(opts.maxStoreBytes) > 0
      ? Math.floor(Number(opts.maxStoreBytes))
      : MAX_STORE_BYTES;
  const maxManifestBytes =
    Number.isFinite(Number(opts.maxManifestBytes)) && Number(opts.maxManifestBytes) > 0
      ? Math.floor(Number(opts.maxManifestBytes))
      : MAX_MANIFEST_BYTES;
  const stopAtStoreCap = opts.stopAtStoreCap === true;
  const snapshotBudgetBytes =
    Number.isFinite(Number(opts.maxSnapshotCompressedBytes)) && Number(opts.maxSnapshotCompressedBytes) > 0
      ? Math.min(maxStoreBytes, Math.floor(Number(opts.maxSnapshotCompressedBytes)))
      : maxStoreBytes;
  const maxSnapshotEntries =
    Number.isFinite(Number(opts.maxSnapshotEntries)) && Number(opts.maxSnapshotEntries) > 0
      ? Math.floor(Number(opts.maxSnapshotEntries))
      : stopAtStoreCap
        ? MAX_AUTO_SNAPSHOT_ENTRIES
        : Infinity;

  const allowedRoots = getAllowedBackupRoots(opts);
  await yieldAsyncTick(signal);
  if (signal?.aborted) {
    return { ok: false, code: 'EABORTED', error: 'Backup operation cancelled' };
  }

  const entries = [...recoveryLinks];
  const candidateQueue = [];
  const skipped = [];
  if (Array.isArray(opts.targets)) {
    for (const rawTarget of opts.targets) {
      if (signal?.aborted) {
        return { ok: false, code: 'EABORTED', error: 'Backup operation cancelled' };
      }
      if (typeof rawTarget !== 'string' || !rawTarget) continue;
      if (isRemoteOrWslUncPath(rawTarget)) {
        skipped.push({ path: rawTarget, reason: 'outside-root' });
        continue;
      }
      const abs = path.resolve(rawTarget);
      const earlyExcl = classifyPathExclusion(abs, { allowedRoots, storeDir });
      if (earlyExcl) {
        skipped.push({ path: abs, reason: earlyExcl });
        continue;
      }
      let lst;
      try {
        lst = await fs.promises.lstat(abs);
      } catch (err) {
        const receipt = creationReceipt(opts, trigger, abs, err, resolveClosestPhysicalPath);
        if (receipt) entries.push(receipt);
        else skipped.push({ path: abs, reason: err?.code === 'ENOENT' ? 'not-found' : 'read-error' });
        continue;
      }
      if (lst.isDirectory() && opts.fileTargets?.includes(rawTarget)) {
        skipped.push({ path: abs, reason: 'not-regular-file' });
        continue;
      }
      if (lst.isDirectory() && !lst.isSymbolicLink()) {
        const walked = await walkDirectoryBoundedAsync(abs, { signal });
        if (signal?.aborted) {
          return { ok: false, code: 'EABORTED', error: 'Backup operation cancelled' };
        }
        for (const sk of walked.skipped) skipped.push(sk);
        for (const f of walked.files) {
          candidateQueue.push({ path: f, groupDir: abs });
        }
      } else {
        candidateQueue.push({ path: abs, groupDir: null });
      }
    }
  } else {
    const discovery = await discoverBackupTargetsDetailedAsync({ ...opts, signal });
    if (signal?.aborted) {
      return { ok: false, code: 'EABORTED', error: 'Backup operation cancelled' };
    }
    for (const sk of discovery.skipped) skipped.push(sk);
    for (const d of discovery.targets) {
      candidateQueue.push({ path: d.path, groupDir: d.groupDir || null, category: d.category || null });
    }
  }

  const seenPaths = new Set();
  const groupBytes = new Map();
  const uniqueBlobSizes = new Map();
  const stagedNewBlobPaths = [];
  let deduplicatedCount = 0;
  let newBlobCount = 0;
  let totalRawBytes = 0;
  let snapshotCompressedBytes = 0;
  let budgetExhausted = false;

  const cleanupStagedBlobs = () => {
    for (const bp of stagedNewBlobPaths) {
      try {
        const lst = fs.lstatSync(bp);
        if (lst.isFile() && !lst.isSymbolicLink()) {
          fs.unlinkSync(bp);
        }
      } catch {
        // rollback of our own staged blob; one left behind is unreferenced and the next prune removes it
      }
    }
  };

  try {
    let processed = 0;
    for (const item of candidateQueue) {
      if (signal?.aborted) {
        cleanupStagedBlobs();
        return { ok: false, code: 'EABORTED', error: 'Backup operation cancelled' };
      }
      processed += 1;
      if (processed % 4 === 0) {
        await yieldAsyncTick(signal);
        if (signal?.aborted) {
          cleanupStagedBlobs();
          return { ok: false, code: 'EABORTED', error: 'Backup operation cancelled' };
        }
      }

      const absPath = path.resolve(item.path);
      const normKey = exactFsKey(absPath);
      if (seenPaths.has(normKey)) continue;
      seenPaths.add(normKey);

      if (stopAtStoreCap && (budgetExhausted || entries.length >= maxSnapshotEntries)) {
        budgetExhausted = true;
        skipped.push({ path: absPath, reason: 'store-cap' });
        continue;
      }

      const excludedReason = classifyPathExclusion(absPath, { allowedRoots, storeDir });
      if (excludedReason) {
        skipped.push({ path: absPath, reason: excludedReason });
        continue;
      }

      const read = await readFileSingleFdForBackupAsync(absPath, maxFileBytes);
      if (signal?.aborted) {
        cleanupStagedBlobs();
        return { ok: false, code: 'EABORTED', error: 'Backup operation cancelled' };
      }
      const postReadExcl = classifyPathExclusion(absPath, { allowedRoots, storeDir });
      if (postReadExcl) {
        skipped.push({ path: absPath, reason: postReadExcl });
        continue;
      }
      if (read.status === 'skip') {
        skipped.push({ path: absPath, reason: read.reason });
        continue;
      }

      if (read.status === 'symlink') {
        const rawTarget = read.symlinkTarget;
        const resolvedLinkTarget = path.isAbsolute(rawTarget)
          ? path.resolve(rawTarget)
          : path.resolve(path.dirname(absPath), rawTarget);
        if (isProtectedBackupAuthPath(resolvedLinkTarget)) {
          skipped.push({ path: absPath, reason: 'protected-auth' });
          continue;
        }
        if (!isPathWithinAllowedRoots(resolvedLinkTarget, allowedRoots)) {
          skipped.push({ path: absPath, reason: 'outside-root' });
          continue;
        }
        if (trigger === `auto:${DANGLING_BACKUP_ACTION}` && (
          !safeDanglingTarget(absPath, rawTarget, allowedRoots) ||
          classifyPathExclusion(resolvedLinkTarget, { allowedRoots, storeDir })
        )) {
          skipped.push({ path: absPath, reason: 'unsafe-link-target' });
          continue;
        }
        entries.push({
          path: absPath,
          kind: 'symlink',
          sha256: null,
          sizeBytes: 0,
          mode: read.mode,
          mtimeMs: read.mtimeMs,
          symlinkTarget: rawTarget,
          ...(IS_WIN && trigger === `auto:${DANGLING_BACKUP_ACTION}` ? { restoreLinkType: windowsBackupLinkType(absPath) } : {}),
        });
        continue;
      }

      if (isBinaryBuffer(read.buffer)) {
        skipped.push({ path: absPath, reason: 'binary' });
        continue;
      }

      if (item.groupDir) {
        const gKey = exactFsKey(item.groupDir);
        const curBytes = groupBytes.get(gKey) || 0;
        if (curBytes + read.sizeBytes > maxSkillDirBytes) {
          skipped.push({ path: absPath, reason: 'exceeds-dir-cap' });
          continue;
        }
        groupBytes.set(gKey, curBytes + read.sizeBytes);
      }

      const shaPre = crypto.createHash('sha256').update(read.buffer).digest('hex');
      const alreadyCounted = uniqueBlobSizes.has(shaPre);
      const remainingBudgetBytes = alreadyCounted
        ? Infinity
        : Math.max(0, snapshotBudgetBytes - snapshotCompressedBytes);

      const blobRes = await writeBlobAtomicAsync(storeDir, blobsDir, read.buffer, { remainingBudgetBytes });
      if (blobRes.createdNew) {
        stagedNewBlobPaths.push(blobRes.blobPath);
      }
      if (signal?.aborted) {
        cleanupStagedBlobs();
        return { ok: false, code: 'EABORTED', error: 'Backup operation cancelled' };
      }
      if (!blobRes.ok && blobRes.code === 'ESTORECAP') {
        if (stopAtStoreCap) {
          budgetExhausted = true;
          skipped.push({ path: absPath, reason: 'store-cap' });
          continue;
        }
        cleanupStagedBlobs();
        return {
          ok: false,
          code: 'ESTORECAP',
          error: `Snapshot compressed size exceeds maximum store limit (${maxStoreBytes} bytes); existing backup history was preserved.`,
        };
      }
      if (!alreadyCounted) {
        uniqueBlobSizes.set(blobRes.sha256, blobRes.compressedBytes);
        snapshotCompressedBytes += blobRes.compressedBytes;
      }
      if (blobRes.deduplicated) deduplicatedCount += 1;
      else newBlobCount += 1;
      totalRawBytes += read.sizeBytes;

      entries.push({
        path: absPath,
        kind: 'file',
        sha256: blobRes.sha256,
        sizeBytes: read.sizeBytes,
        mode: read.mode,
        mtimeMs: read.mtimeMs,
        // Discovery category (e.g. `statusline`, `harness-config`) for structured restore/export (#664, #667).
        ...(item.category ? { category: item.category } : {}),
      });
    }

    if (snapshotCompressedBytes > maxStoreBytes) {
      cleanupStagedBlobs();
      return {
        ok: false,
        code: 'ESTORECAP',
        error: `Snapshot compressed size (${snapshotCompressedBytes} bytes) exceeds maximum store limit (${maxStoreBytes} bytes); existing backup history was preserved.`,
      };
    }

    if (stopAtStoreCap && entries.length === 0) {
      cleanupStagedBlobs();
      return {
        ok: true,
        snapshot: null,
        storeDir,
        deduplicatedCount: 0,
        newBlobCount: 0,
        totalRawBytes: 0,
        snapshotCompressedBytes: 0,
        pruned: null,
        storeCapExhausted: true,
        skipped,
      };
    }

    // A skipped link counts too: removing it would lose the only record of its target. The caller may
    // exempt a link that leaves the allowed roots, when it reports that removal itself.
    const incomplete = opts.requireComplete
      ? skipped.filter((s) => !(s.reason === 'outside-root' && opts.droppableLinks?.includes(s.path)))
      : [];
    if (incomplete.length > 0) {
      // Before publishing, so a refused backup never costs an older snapshot its retention slot.
      cleanupStagedBlobs();
      return {
        ok: false,
        code: 'EPREBACKUP',
        error: `backup skipped ${incomplete.length} file(s): ${incomplete[0].path} (${incomplete[0].reason})`,
        skipped,
      };
    }

    if (Array.isArray(opts.requiredPaths) && opts.requiredPaths.length > 0) {
      const capturedFileKeys = new Set(
        entries.filter((e) => e?.kind === 'file' && typeof e.sha256 === 'string').map((e) => exactFsKey(e.path))
      );
      const uncaptured = opts.requiredPaths.filter((p) => !capturedFileKeys.has(exactFsKey(p)));
      if (uncaptured.length > 0) {
        cleanupStagedBlobs();
        const skipReasons = new Map(skipped.map((s) => [exactFsKey(s.path), s.reason]));
        const details = uncaptured
          .map((p) => `${p} (${skipReasons.get(exactFsKey(p)) || 'not captured'})`)
          .join(', ');
        return {
          ok: false,
          code: 'EPREBACKUP',
          error: `Pre-restore safety snapshot could not capture existing live file(s): ${details}`,
          missingPaths: uncaptured,
          skipped,
        };
      }
    }

    // Before retention sees the manifest: a file that vanished since the caller's scan makes it partial.
    markLostPaths(opts.expectedPaths, entries, skipped);

    const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
    const id = generateSnapshotId(nowMs);
    const snapshot = {
      schema: BACKUP_SCHEMA_VERSION,
      exactPaths: true,
      id,
      createdAt: new Date(nowMs).toISOString(),
      trigger,
      ...(typeof opts.scope === 'string' && opts.scope ? { scope: opts.scope } : {}),
      note,
      platform: process.platform,
      hmVersion: getAppVersion(),
      entries,
      skipped,
    };

    const manifestPayload = JSON.stringify(snapshot, null, 2) + '\n';
    if (Buffer.byteLength(manifestPayload, 'utf8') > maxManifestBytes) {
      cleanupStagedBlobs();
      return {
        ok: false,
        code: 'EMANIFESTSIZE',
        error: `Snapshot manifest (${Buffer.byteLength(manifestPayload, 'utf8')} bytes) exceeds maximum size limit (${maxManifestBytes} bytes).`,
      };
    }

    if (signal?.aborted) {
      cleanupStagedBlobs();
      return { ok: false, code: 'EABORTED', error: 'Backup operation cancelled' };
    }

    const snapPath = path.join(snapshotsDir, `${id}.json`);
    await writeFileAtomicSecureAsync(snapPath, manifestPayload, 0o600);

    let pruned = null;
    let retentionWarning = null;
    if (!opts.skipPrune) {
      await yieldAsyncTick(null);
      // The manifest is published: a retention failure must not reach the blob cleanup below.
      try {
        pruned = await pruneBackupStoreUnlockedAsync(dirs, {
          ...opts,
          keepSnapshotId: id,
          keepSnapshotIds: opts.keepSnapshotIds,
        });
      } catch (err) {
        pruned = { ok: false, error: err?.message || String(err) };
      }
      if (pruned && !pruned.ok) {
        retentionWarning = pruned.error || 'Retention prune could not complete cleanly';
      } else if (pruned?.warning) {
        retentionWarning = pruned.warning;
      }
    }

    return {
      ok: true,
      snapshot,
      storeDir,
      deduplicatedCount,
      newBlobCount,
      totalRawBytes,
      snapshotCompressedBytes,
      pruned,
      ...(budgetExhausted ? { storeCapExhausted: true } : {}),
      ...(retentionWarning ? { retentionWarning, pruneError: retentionWarning } : {}),
    };
  } catch (err) {
    cleanupStagedBlobs();
    return {
      ok: false,
      code: err?.code || 'EIO',
      error: err?.message || String(err),
    };
  }
}

export async function createBackupSnapshotAsync(opts = {}) {
  const storeDir = getBackupStoreDir(opts);
  return withBackupStoreLockAsync(
    storeDir,
    async (dirs) => createBackupSnapshotUnlockedAsync(dirs, opts),
    {
      create: true,
      hasExplicitStoreOverride: hasExplicitBackupStoreOverride(opts),
      lockTimeoutMs: opts.lockTimeoutMs,
      staleLockMs: opts.staleLockMs,
      signal: opts.signal,
    }
  );
}

export async function listBackupSnapshotsAsync(opts = {}) {
  const signal = opts?.signal || null;
  if (signal?.aborted) {
    return { ok: false, code: 'EABORTED', error: 'Backup list cancelled' };
  }
  await yieldAsyncTick(signal);
  if (signal?.aborted) {
    return { ok: false, code: 'EABORTED', error: 'Backup list cancelled' };
  }
  const storeDir = getBackupStoreDir(opts);
  const dirs = validateBackupStoreDirs(storeDir, { create: false });
  if (!dirs.ok) return dirs;
  if (!dirs.exists) {
    return {
      ok: true,
      storeDir: dirs.storeDir,
      snapshots: [],
      totalBlobBytes: 0,
      blobCount: 0,
      scanErrors: [],
    };
  }

  const [loaded, blobScan] = await Promise.all([
    loadAllSnapshotsDetailedAsync(dirs.snapshotsDir, { signal }),
    scanBlobSizesAsync(dirs.blobsDir, { signal }),
  ]);
  if (signal?.aborted) {
    return { ok: false, code: 'EABORTED', error: 'Backup list cancelled' };
  }

  const snapshots = loaded.records.map(({ snapshot: s }) => {
    const entries = Array.isArray(s.entries) ? s.entries : [];
    const totalSizeBytes = entries.reduce((sum, e) => sum + (Number(e?.sizeBytes) || 0), 0);
    return {
      id: s.id,
      createdAt: s.createdAt,
      trigger: s.trigger,
      pinned: s.pinned === true,
      ...(typeof s.scope === 'string' ? { scope: s.scope } : {}),
      note: s.note || '',
      platform: s.platform || process.platform,
      hmVersion: s.hmVersion || '',
      entryCount: entries.length,
      skippedCount: Array.isArray(s.skipped) ? s.skipped.length : 0,
      totalSizeBytes,
    };
  });

  return {
    ok: true,
    storeDir: dirs.storeDir,
    snapshots,
    totalBlobBytes: blobScan.totalBytes,
    blobCount: blobScan.sizes.size,
    scanErrors: loaded.scanErrors,
    blobScanErrors: blobScan.errors,
  };
}

export async function getBackupSnapshotAsync(id, opts = {}) {
  const signal = opts?.signal || null;
  if (signal?.aborted) {
    return { ok: false, code: 'EABORTED', error: 'Backup read cancelled' };
  }
  await yieldAsyncTick(signal);
  if (signal?.aborted) {
    return { ok: false, code: 'EABORTED', error: 'Backup read cancelled' };
  }
  const storeDir = getBackupStoreDir(opts);
  const dirs = validateBackupStoreDirs(storeDir, { create: false });
  if (!dirs.ok) return dirs;
  const res = await readSnapshotManifestFileAsync(dirs.snapshotsDir, id);
  if (signal?.aborted) {
    return { ok: false, code: 'EABORTED', error: 'Backup read cancelled' };
  }
  if (!res.ok) return res;
  return { ok: true, snapshot: res.snapshot, fileId: res.fileId, filePath: res.filePath, storeDir: dirs.storeDir };
}

export async function createPreMutationBackupAsync(actionName, targetPaths, opts = {}) {
  const safeAction = String(actionName || 'mutation')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'mutation';
  const targets = Array.isArray(targetPaths) ? targetPaths.filter((p) => typeof p === 'string' && p.length > 0) : [];
  if (targets.length === 0) {
    return { ok: false, error: 'No target paths provided for pre-mutation backup' };
  }
  try {
    return await createBackupSnapshotAsync({
      ...opts,
      trigger: `auto:${safeAction}`,
      note: opts.note || `Automatic backup before ${safeAction}`,
      targets,
    });
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

// A pending receipt cannot authorize removal. Publish under the store lock and
// activate the receipt only for the exact inode linked into the destination.
export async function publishDoctorCreation(id, target, hash, publish, opts = {}) {
  const storeDir = getBackupStoreDir(opts);
  return withBackupStoreLockAsync(storeDir, (dirs) => {
    const got = readSnapshotManifestFile(dirs.snapshotsDir, id);
    if (!got.ok) return got;
    const { snapshot } = got;
    const entry = snapshot.entries[0];
    if (snapshot.entries.length !== 1 || snapshot.exactPaths !== true || !validCreationPath(snapshot.trigger, target) ||
        entry?.path !== target || entry.kind !== 'absent' || entry.pending !== true || entry.createdSha256 !== hash) {
      return { ok: false, error: 'The pending creation receipt does not match this edit.' };
    }
    entry.fileId = publish();
    entry.pending = false;
    try {
      writeFileAtomicSecure(got.filePath, JSON.stringify(snapshot, null, 2) + '\n', 0o600);
      return { ok: true };
    } catch {
      const rollback = undoCreation(entry, readFileSingleFdForBackup, MAX_FILE_BYTES, resolveClosestPhysicalPath);
      return { ok: false, error: rollback.ok ? 'Receipt update failed. Doctor reverted the creation.' :
        `Receipt update failed after creation. ${rollback.error}` };
    }
  }, { create: false, signal: opts.signal, hasExplicitStoreOverride: hasExplicitBackupStoreOverride(opts) });
}

export function createPreMutationBackup(actionName, targetPaths, opts = {}) {
  const safeAction = String(actionName || 'mutation')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'mutation';
  const targets = Array.isArray(targetPaths) ? targetPaths.filter((p) => typeof p === 'string' && p.length > 0) : [];
  if (targets.length === 0) {
    return { ok: false, error: 'No target paths provided for pre-mutation backup' };
  }
  try {
    return createBackupSnapshot({
      ...opts,
      trigger: `auto:${safeAction}`,
      note: opts.note || `Automatic backup before ${safeAction}`,
      targets,
    });
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

export function listBackupSnapshots(opts = {}) {
  const storeDir = getBackupStoreDir(opts);
  const dirs = validateBackupStoreDirs(storeDir, { create: false });
  if (!dirs.ok) return dirs;
  if (!dirs.exists) {
    return {
      ok: true,
      storeDir: dirs.storeDir,
      snapshots: [],
      totalBlobBytes: 0,
      blobCount: 0,
      scanErrors: [],
    };
  }

  const loaded = loadAllSnapshotsDetailed(dirs.snapshotsDir);
  const { sizes, totalBytes, errors: blobScanErrors } = scanBlobSizes(dirs.blobsDir);

  const snapshots = loaded.records.map(({ snapshot: s }) => {
    const entries = Array.isArray(s.entries) ? s.entries : [];
    const totalSizeBytes = entries.reduce((sum, e) => sum + (Number(e?.sizeBytes) || 0), 0);
    return {
      id: s.id,
      createdAt: s.createdAt,
      trigger: s.trigger,
      pinned: s.pinned === true,
      ...(typeof s.scope === 'string' ? { scope: s.scope } : {}),
      note: s.note || '',
      platform: s.platform || process.platform,
      hmVersion: s.hmVersion || '',
      entryCount: entries.length,
      skippedCount: Array.isArray(s.skipped) ? s.skipped.length : 0,
      totalSizeBytes,
    };
  });

  return {
    ok: true,
    storeDir: dirs.storeDir,
    snapshots,
    totalBlobBytes: totalBytes,
    blobCount: sizes.size,
    scanErrors: loaded.scanErrors,
    blobScanErrors,
  };
}

export function getBackupSnapshot(id, opts = {}) {
  const storeDir = getBackupStoreDir(opts);
  const dirs = validateBackupStoreDirs(storeDir, { create: false });
  if (!dirs.ok) return dirs;
  const res = readSnapshotManifestFile(dirs.snapshotsDir, id);
  if (!res.ok) return res;
  return { ok: true, snapshot: res.snapshot, fileId: res.fileId, filePath: res.filePath, storeDir: dirs.storeDir };
}

/**
 * Raw bytes of one regular-file entry of a snapshot, matched by exact recorded path. Reads only from the
 * content-addressed store (never the live path) and verifies the blob hash. Callers must redact before display.
 *
 * @param {string} id
 * @param {string} entryPath
 * @param {Record<string, any>} [opts]
 * @returns {{ ok: boolean, buffer?: Buffer, entry?: Record<string, any>, code?: string, error?: string }}
 */
export function readBackupEntryBytes(id, entryPath, opts = {}) {
  if (typeof entryPath !== 'string' || !entryPath.trim()) {
    return { ok: false, code: 'EINVAL', error: 'Entry path cannot be empty' };
  }
  return withBackupStoreLock(
    getBackupStoreDir(opts),
    (dirs) => {
      if (!dirs.exists) return { ok: false, code: 'ENOENT', error: `Snapshot "${String(id ?? '')}" not found` };
      const got = readSnapshotManifestFile(dirs.snapshotsDir, id);
      if (!got.ok) return got;
      const wanted = exactFsKey(entryPath);
      const entry = (got.snapshot.entries || []).find((e) => e?.kind === 'file' && exactFsKey(e.path) === wanted);
      if (!entry || typeof entry.sha256 !== 'string' || !SHA256_HEX_RE.test(entry.sha256)) {
        return { ok: false, code: 'ENOENT', error: 'Entry not found in snapshot' };
      }
      const blob = readAndVerifyBlob(dirs.storeDir, entry.sha256);
      if (!blob.ok) return { ok: false, code: 'EIO', error: String(blob.error || 'blob unreadable') };
      return { ok: true, buffer: blob.buffer, entry };
    },
    {
      create: false,
      hasExplicitStoreOverride: hasExplicitBackupStoreOverride(opts),
      lockTimeoutMs: opts.lockTimeoutMs,
      staleLockMs: opts.staleLockMs,
    }
  );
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

function matchSnapshotEntries(entries, targetPath, snapshotId, opts = {}, snapshotEntryKeys = null, allowLegacyRemap = true) {
  if (targetPath === undefined || targetPath === null) {
    return { ok: true, entries };
  }
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    return { ok: false, code: 'EINVAL', error: 'Target path cannot be empty or whitespace' };
  }
  const raw = IS_WIN ? targetPath.trim() : targetPath;
  const resolved = path.resolve(raw);
  const normRaw = exactFsKey(resolved);
  const entryCandidateKeys = (e) => {
    const k1 = exactFsKey(e.path);
    if (!allowLegacyRemap) return [k1];
    const remapped = remapLegacyConfigEntryPath(e.path, opts, snapshotEntryKeys);
    const k2 = exactFsKey(remapped);
    return k2 && k2 !== k1 ? [k1, k2] : [k1];
  };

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

/**
 * Diff text for one backup entry: structural `env`/`headers`/secret-key masking (JSON/JSONC, TOML, YAML) and
 * then the regex secret scrub, so opaque MCP credentials never reach CLI, TUI or MCP diff output.
 *
 * @param {string} text
 * @param {string} entryPath
 * @returns {string}
 */
function redactForBackupDiff(text, entryPath) {
  return redactStructuredConfigText(String(text ?? ''), { filePath: entryPath, homeDir: '' });
}

export function diffBackupSnapshot(id, targetPath = undefined, opts = {}) {
  if (targetPath !== undefined && targetPath !== null && (typeof targetPath !== 'string' || !targetPath.trim())) {
    return { ok: false, code: 'EINVAL', error: 'Diff target path cannot be empty or whitespace' };
  }
  const storeDir = getBackupStoreDir(opts);
  return withBackupStoreLock(
    storeDir,
    (dirs) => {
      if (!dirs.exists) {
        return { ok: false, code: 'ENOENT', error: `Snapshot "${String(id ?? '')}" not found` };
      }
      const got = readSnapshotManifestFile(dirs.snapshotsDir, id);
      if (!got.ok) return got;

      const { snapshot } = got;
      const allowLegacyRemap = snapshot.exactPaths !== true;
      const snapshotEntryKeys = new Set((snapshot.entries || []).map((e) => exactFsKey(e.path)));
      const matchRes = matchSnapshotEntries(snapshot.entries || [], targetPath, id, opts, snapshotEntryKeys, allowLegacyRemap);
      if (!matchRes.ok) return matchRes;

      const allowedRoots = getAllowedBackupRoots(opts);
      const files = [];

      for (const entry of matchRes.entries) {
        const effectivePath = allowLegacyRemap
          ? remapLegacyConfigEntryPath(entry.path, opts, snapshotEntryKeys)
          : entry.path;
        const safeEntryPath = sanitizeText(String(effectivePath || '')).replace(/[\r\n]+/g, ' ');
        // Reject ANY non-null exclusion reason before reading live disk (Finding #7)
        const excl = classifyPathExclusion(effectivePath, { allowedRoots, storeDir: dirs.storeDir });
        if (excl !== null) {
          files.push({
            path: effectivePath,
            kind: entry.kind,
            status: 'error',
            identical: false,
            error: `Refused live diff for excluded target (${excl})`,
            unifiedLines: [],
            stats: { added: 0, removed: 0, modified: 0, unchanged: 0 },
          });
          continue;
        }

        if (entry.kind === 'absent') {
          files.push(creationDiff(entry, readFileSingleFdForBackup, MAX_FILE_BYTES, resolveClosestPhysicalPath));
          continue;
        }
        if (entry.kind === 'symlink') {
          const expectedTarget = String(entry.symlinkTarget || '');
          const safeExpected = sanitizeText(expectedTarget).replace(/[\r\n]+/g, ' ');
          let liveStatus = 'modified';
          let liveLine = '';
          try {
            const lst = fs.lstatSync(effectivePath);
            if (lst.isSymbolicLink()) {
              const liveTarget = fs.readlinkSync(effectivePath);
              const safeLive = sanitizeText(liveTarget).replace(/[\r\n]+/g, ' ');
              if (liveTarget === expectedTarget) {
                liveStatus = 'identical';
                liveLine = ` symlink -> ${safeLive}`;
              } else {
                liveStatus = 'modified';
                liveLine = `+symlink -> ${safeLive}`;
              }
            } else {
              liveStatus = 'modified';
              liveLine = `+live path is ${lst.isDirectory() ? 'directory' : 'regular file'} (not symlink)`;
            }
          } catch (err) {
            if (err?.code === 'ENOENT') {
              liveStatus = 'missing';
              liveLine = '+live path is missing';
            } else {
              files.push({
                path: effectivePath,
                kind: 'symlink',
                status: 'error',
                identical: false,
                error: err?.code || err?.message || 'lstat error',
                unifiedLines: [],
                stats: { added: 0, removed: 0, modified: 0, unchanged: 0 },
              });
              continue;
            }
          }

          files.push({
            path: effectivePath,
            kind: 'symlink',
            status: liveStatus,
            identical: liveStatus === 'identical',
            unifiedLines:
              liveStatus === 'identical'
                ? [`--- backup:${id} (${safeEntryPath})`, `+++ live (${safeEntryPath})`, liveLine]
                : [`--- backup:${id} (${safeEntryPath})`, `+++ live (${safeEntryPath})`, `-symlink -> ${safeExpected}`, liveLine],
            stats: {
              added: liveStatus === 'identical' ? 0 : 1,
              removed: liveStatus === 'identical' ? 0 : 1,
              modified: 0,
              unchanged: liveStatus === 'identical' ? 1 : 0,
            },
          });
          continue;
        }

        const blob = readAndVerifyBlob(dirs.storeDir, entry.sha256);
        if (!blob.ok) {
          files.push({
            path: effectivePath,
            kind: 'file',
            status: 'error',
            identical: false,
            error: blob.error,
            unifiedLines: [],
            stats: { added: 0, removed: 0, modified: 0, unchanged: 0 },
          });
          continue;
        }

        let liveBuf = null;
        let liveMissing = false;
        let liveError = null;

        const liveRead = readFileSingleFdForBackup(effectivePath, MAX_FILE_BYTES);
        if (liveRead.status === 'file') {
          if (isBinaryBuffer(liveRead.buffer)) {
            liveError = 'live-file-is-binary';
          } else {
            liveBuf = liveRead.buffer;
          }
        } else if (liveRead.reason === 'not-found') {
          liveMissing = true;
        } else {
          liveError = liveRead.reason || 'read-error';
        }

        if (liveError) {
          files.push({
            path: effectivePath,
            kind: 'file',
            status: 'error',
            identical: false,
            error: liveError,
            unifiedLines: [],
            stats: { added: 0, removed: 0, modified: 0, unchanged: 0 },
          });
          continue;
        }

        const rawIdentical = !liveMissing && liveBuf !== null && Buffer.compare(blob.buffer, liveBuf) === 0;
        if (rawIdentical) {
          files.push({
            path: effectivePath,
            kind: 'file',
            status: 'identical',
            identical: true,
            differsOnlyInRedacted: false,
            diff: null,
            unifiedLines: [`--- backup:${id} (${safeEntryPath})`, `+++ live (${safeEntryPath})`, '(no differences)'],
            stats: { added: 0, removed: 0, modified: 0, unchanged: 0 },
          });
          continue;
        }

        const backupText = redactForBackupDiff(blob.buffer.toString('utf8'), effectivePath);
        const liveText = liveMissing || !liveBuf ? '' : redactForBackupDiff(liveBuf.toString('utf8'), effectivePath);

        const diff = computeLineDiff(backupText, liveText, {
          contextLines: opts.contextLines ?? 3,
        });
        const differsOnlyInRedacted = !liveMissing && Boolean(diff.identical);
        const unifiedLines = renderUnifiedDiff(diff, {
          leftLabel: `backup:${id} (${safeEntryPath})`,
          rightLabel: liveMissing ? `live (missing: ${safeEntryPath})` : `live (${safeEntryPath})`,
          changesOnly: opts.changesOnly ?? true,
          width: opts.width,
        });
        if (differsOnlyInRedacted) {
          unifiedLines.push(' [modified: differences exist only in redacted secret values or beyond diff display limit]');
        }

        files.push({
          path: effectivePath,
          kind: 'file',
          status: liveMissing ? 'missing' : 'modified',
          identical: false,
          differsOnlyInRedacted,
          diff,
          unifiedLines,
          stats: diff.stats,
        });
      }

      return {
        ok: true,
        snapshotId: id,
        files,
      };
    },
    {
      create: false,
      hasExplicitStoreOverride: hasExplicitBackupStoreOverride(opts),
      lockTimeoutMs: opts.lockTimeoutMs,
      staleLockMs: opts.staleLockMs,
    }
  );
}

/**
 * Non-blocking async variant of `diffBackupSnapshot`.
 * Uses async lock backoff polling (never `Atomics.wait`), async `zlib.gunzip`, and event-loop
 * yielding so diffing snapshots in the TUI never freezes the main thread.
 */
export async function diffBackupSnapshotAsync(id, targetPath = undefined, opts = {}) {
  if (targetPath !== undefined && targetPath !== null && (typeof targetPath !== 'string' || !targetPath.trim())) {
    return { ok: false, code: 'EINVAL', error: 'Diff target path cannot be empty or whitespace' };
  }
  const signal = opts?.signal || null;
  if (signal?.aborted) {
    return { ok: false, code: 'EABORTED', error: 'Backup diff cancelled' };
  }
  const storeDir = getBackupStoreDir(opts);
  return withBackupStoreLockAsync(
    storeDir,
    async (dirs) => {
      if (signal?.aborted) {
        return { ok: false, code: 'EABORTED', error: 'Backup diff cancelled' };
      }
      if (!dirs.exists) {
        return { ok: false, code: 'ENOENT', error: `Snapshot "${String(id ?? '')}" not found` };
      }
      const got = await readSnapshotManifestFileAsync(dirs.snapshotsDir, id);
      if (signal?.aborted) {
        return { ok: false, code: 'EABORTED', error: 'Backup diff cancelled' };
      }
      if (!got.ok) return got;

      const { snapshot } = got;
      const allowLegacyRemap = snapshot.exactPaths !== true;
      const snapshotEntryKeys = new Set((snapshot.entries || []).map((e) => exactFsKey(e.path)));
      const matchRes = matchSnapshotEntries(snapshot.entries || [], targetPath, id, opts, snapshotEntryKeys, allowLegacyRemap);
      if (!matchRes.ok) return matchRes;

      const allowedRoots = getAllowedBackupRoots(opts);
      const files = [];

      for (const entry of matchRes.entries) {
        await yieldAsyncTick(signal);
        if (signal?.aborted) {
          return { ok: false, code: 'EABORTED', error: 'Backup diff cancelled' };
        }
        const effectivePath = allowLegacyRemap
          ? remapLegacyConfigEntryPath(entry.path, opts, snapshotEntryKeys)
          : entry.path;
        const safeEntryPath = sanitizeText(String(effectivePath || '')).replace(/[\r\n]+/g, ' ');
        const excl = classifyPathExclusion(effectivePath, { allowedRoots, storeDir: dirs.storeDir });
        if (excl !== null) {
          files.push({
            path: effectivePath,
            kind: entry.kind,
            status: 'error',
            identical: false,
            error: `Refused live diff for excluded target (${excl})`,
            unifiedLines: [],
            stats: { added: 0, removed: 0, modified: 0, unchanged: 0 },
          });
          continue;
        }

        if (entry.kind === 'absent') {
          files.push(creationDiff(entry, readFileSingleFdForBackup, MAX_FILE_BYTES, resolveClosestPhysicalPath));
          continue;
        }
        if (entry.kind === 'symlink') {
          const expectedTarget = String(entry.symlinkTarget || '');
          const safeExpected = sanitizeText(expectedTarget).replace(/[\r\n]+/g, ' ');
          let liveStatus = 'modified';
          let liveLine = '';
          try {
            // Re-validate containment immediately before reading symlink metadata (no await gap)
            const symExcl = classifyPathExclusion(effectivePath, { allowedRoots, storeDir: dirs.storeDir });
            if (symExcl !== null) {
              files.push({
                path: effectivePath,
                kind: 'symlink',
                status: 'error',
                identical: false,
                error: `Refused live diff for excluded target (${symExcl})`,
                unifiedLines: [],
                stats: { added: 0, removed: 0, modified: 0, unchanged: 0 },
              });
              continue;
            }
            const lst = fs.lstatSync(effectivePath);
            if (lst.isSymbolicLink()) {
              const liveTarget = fs.readlinkSync(effectivePath);
              const safeLive = sanitizeText(liveTarget).replace(/[\r\n]+/g, ' ');
              if (liveTarget === expectedTarget) {
                liveStatus = 'identical';
                liveLine = ` symlink -> ${safeLive}`;
              } else {
                liveStatus = 'modified';
                liveLine = `+symlink -> ${safeLive}`;
              }
            } else {
              liveStatus = 'modified';
              liveLine = `+live path is ${lst.isDirectory() ? 'directory' : 'regular file'} (not symlink)`;
            }
          } catch (err) {
            if (err?.code === 'ENOENT') {
              liveStatus = 'missing';
              liveLine = '+live path is missing';
            } else {
              files.push({
                path: effectivePath,
                kind: 'symlink',
                status: 'error',
                identical: false,
                error: err?.code || err?.message || 'lstat error',
                unifiedLines: [],
                stats: { added: 0, removed: 0, modified: 0, unchanged: 0 },
              });
              continue;
            }
          }

          files.push({
            path: effectivePath,
            kind: 'symlink',
            status: liveStatus,
            identical: liveStatus === 'identical',
            unifiedLines:
              liveStatus === 'identical'
                ? [`--- backup:${id} (${safeEntryPath})`, `+++ live (${safeEntryPath})`, liveLine]
                : [`--- backup:${id} (${safeEntryPath})`, `+++ live (${safeEntryPath})`, `-symlink -> ${safeExpected}`, liveLine],
            stats: {
              added: liveStatus === 'identical' ? 0 : 1,
              removed: liveStatus === 'identical' ? 0 : 1,
              modified: 0,
              unchanged: liveStatus === 'identical' ? 1 : 0,
            },
          });
          continue;
        }

        const blob = await readAndVerifyBlobAsync(dirs.storeDir, entry.sha256);
        if (signal?.aborted) {
          return { ok: false, code: 'EABORTED', error: 'Backup diff cancelled' };
        }
        if (!blob.ok) {
          files.push({
            path: effectivePath,
            kind: 'file',
            status: 'error',
            identical: false,
            error: blob.error,
            unifiedLines: [],
            stats: { added: 0, removed: 0, modified: 0, unchanged: 0 },
          });
          continue;
        }

        // Revalidate physical parent containment AFTER async blob decompression and immediately
        // before opening the live file (with no await in between) to block parent-symlink swap races.
        const postAwaitExcl = classifyPathExclusion(effectivePath, { allowedRoots, storeDir: dirs.storeDir });
        if (postAwaitExcl !== null) {
          files.push({
            path: effectivePath,
            kind: 'file',
            status: 'error',
            identical: false,
            error: `Refused live diff for excluded target (${postAwaitExcl})`,
            unifiedLines: [],
            stats: { added: 0, removed: 0, modified: 0, unchanged: 0 },
          });
          continue;
        }

        let liveBuf = null;
        let liveMissing = false;
        let liveError = null;

        const liveRead = readFileSingleFdForBackup(effectivePath, MAX_FILE_BYTES);
        const postReadExcl = classifyPathExclusion(effectivePath, { allowedRoots, storeDir: dirs.storeDir });
        if (postReadExcl !== null) {
          liveError = `Refused live diff for excluded target (${postReadExcl})`;
        } else if (liveRead.status === 'file') {
          if (isBinaryBuffer(liveRead.buffer)) {
            liveError = 'live-file-is-binary';
          } else {
            liveBuf = liveRead.buffer;
          }
        } else if (liveRead.reason === 'not-found') {
          liveMissing = true;
        } else {
          liveError = liveRead.reason || 'read-error';
        }

        if (liveError) {
          files.push({
            path: effectivePath,
            kind: 'file',
            status: 'error',
            identical: false,
            error: liveError,
            unifiedLines: [],
            stats: { added: 0, removed: 0, modified: 0, unchanged: 0 },
          });
          continue;
        }

        const rawIdentical = !liveMissing && liveBuf !== null && Buffer.compare(blob.buffer, liveBuf) === 0;
        if (rawIdentical) {
          files.push({
            path: effectivePath,
            kind: 'file',
            status: 'identical',
            identical: true,
            differsOnlyInRedacted: false,
            diff: null,
            unifiedLines: [`--- backup:${id} (${safeEntryPath})`, `+++ live (${safeEntryPath})`, '(no differences)'],
            stats: { added: 0, removed: 0, modified: 0, unchanged: 0 },
          });
          continue;
        }

        const backupText = redactForBackupDiff(blob.buffer.toString('utf8'), effectivePath);
        const liveText = liveMissing || !liveBuf ? '' : redactForBackupDiff(liveBuf.toString('utf8'), effectivePath);

        const diff = computeLineDiff(backupText, liveText, {
          contextLines: opts.contextLines ?? 3,
        });
        const differsOnlyInRedacted = !liveMissing && Boolean(diff.identical);
        const unifiedLines = renderUnifiedDiff(diff, {
          leftLabel: `backup:${id} (${safeEntryPath})`,
          rightLabel: liveMissing ? `live (missing: ${safeEntryPath})` : `live (${safeEntryPath})`,
          changesOnly: opts.changesOnly ?? true,
          width: opts.width,
        });
        if (differsOnlyInRedacted) {
          unifiedLines.push(' [modified: differences exist only in redacted secret values or beyond diff display limit]');
        }

        files.push({
          path: effectivePath,
          kind: 'file',
          status: liveMissing ? 'missing' : 'modified',
          identical: false,
          differsOnlyInRedacted,
          diff,
          unifiedLines,
          stats: diff.stats,
        });
      }

      return {
        ok: true,
        snapshotId: id,
        files,
      };
    },
    {
      create: false,
      hasExplicitStoreOverride: hasExplicitBackupStoreOverride(opts),
      lockTimeoutMs: opts.lockTimeoutMs,
      staleLockMs: opts.staleLockMs,
      lockless: opts.lockless === true,
      signal,
    }
  );
}

// Prefer the outermost allowed root so a nested root cannot hide a linked
// component. A configured root itself may be an intentional home alias.
function getRestoreRoots(allowedRoots) {
  const roots = new Map();
  for (const root of allowedRoots) {
    const realRoot = resolveClosestPhysicalPath(root);
    if (exactFsKey(realRoot) === exactFsKey(path.parse(realRoot).root)) continue;
    roots.set(root, realRoot);
    roots.set(realRoot, realRoot);
  }
  return [...roots].sort(([a], [b]) => a.length - b.length);
}

function planRestorePath(file, roots, storeDir, recovery, linkEntries) {
  const anchor = roots.find(([dir]) => isPathInsideOrEqual(file, dir));
  if (!anchor || exactFsKey(anchor[0]) === exactFsKey(file) || isRemoteOrWslUncPath(file)) {
    throw Object.assign(new Error(`Refused restore outside a configured root: "${file}"`), { code: 'EACCES' });
  }
  const [root, realRoot] = anchor;
  checkRestoreRoot({ root, realRoot });
  const realStoreDir = resolveClosestPhysicalPath(storeDir);
  const physicalFile = path.join(realRoot, path.relative(root, file));
  // Check the eventual destination, even when an existing ancestor currently
  // points elsewhere. The restore walk detaches that link before descending.
  for (const candidate of [file, physicalFile]) {
    const reason = classifyPathRulesOnly(candidate, { storeDir, realStoreDir });
    if (reason) throw Object.assign(new Error(`Refused to restore excluded target "${file}" (${reason})`), { code: 'EACCES' });
  }
  const state = inspectRestorePath(root, file, Boolean(recovery), realRoot, linkEntries);
  if (recovery) {
    if (state.link || state.liveExists) {
      throw Object.assign(new Error(`Move the current entry aside before recovering the link at "${file}"`), { code: 'ECONFLICT' });
    }
    return { root, realRoot, ...state, action: 'create', recovery };
  }
  if (state.link) {
    const linkPath = state.link.path;
    const physicalLink = path.join(realRoot, path.relative(root, linkPath));
    if (exactFsKey(fs.realpathSync(path.dirname(linkPath))) !== exactFsKey(path.dirname(physicalLink))) {
      throw Object.assign(new Error('Restore parent changed during preflight'), { code: 'ECONFLICT' });
    }
    if (isPathInsideOrEqual(storeDir, linkPath) || isPathInsideOrEqual(realStoreDir, physicalLink) || storeUsesLink(storeDir, state.link)) {
      throw Object.assign(new Error('Refused to detach an ancestor of the backup store'), { code: 'EACCES' });
    }
    // Preserve exclusions on the link itself and on protected physical parents.
    const linkReason = classifyPathRulesOnly(linkPath, { storeDir, realStoreDir });
    const linkTarget = path.resolve(path.dirname(physicalLink), state.link.entry.symlinkTarget);
    const targetFile = path.resolve(linkTarget, path.relative(linkPath, file));
    const reason = linkReason || classifyPathRulesOnly(targetFile, { storeDir, realStoreDir });
    if (reason) throw Object.assign(new Error(`Refused to restore excluded target "${file}" (${reason})`), { code: 'EACCES' });
  }
  const action = state.liveExists || state.link?.path === file ? 'overwrite' : 'create';
  return { root, realRoot, action, ...state };
}

// A pre-restore snapshot keeps the link text (even for an external target).
// It must not read or discover files in the target. The detach worker checks
// this same link text and identity again in the selected parent directory.
function getRecoveryLinks(plan) {
  const entries = new Map();
  for (const { link } of plan) {
    if (link) entries.set(link.key, link.entry);
  }
  return [...entries.values()];
}

function checkRestoreRoot(item) {
  if (exactFsKey(resolveClosestPhysicalPath(item.root)) !== exactFsKey(item.realRoot)) {
    throw Object.assign(new Error('Restore root changed before write'), { code: 'ECONFLICT' });
  }
}

function commitRestoreItem(item, bytes, hashes, replaced, asyncMode = false) {
  checkRestoreRoot(item);
  const link = item.link && !replaced.has(item.link.key) ? item.link : null;
  const expectedHash = hashes.get(exactFsKey(item.path));
  if (item.liveExists && !expectedHash) {
    throw Object.assign(new Error('Missing pre-restore file hash'), { code: 'EPREBACKUP' });
  }
  return runRestoreWorker({
    anchor: item.anchor, parts: item.parts, link, recovery: item.recovery, expectedHash,
    mode: item.mode, sha256: item.sha256, limit: MAX_FILE_BYTES,
  }, bytes, asyncMode);
}

// Node's Windows lstat identifies a link, but cannot distinguish a junction, a directory
// symlink and a file symlink. Capture the reparse type before removing a dangling link.
function windowsBackupLinkType(file) {
  // Get-Item loads PowerShell modules and can stall under a headless account.
  // Read the attributes of the link itself, including when its target is absent.
  const script = `
    if ($ExecutionContext.SessionState.LanguageMode -eq 'FullLanguage') {
      $attrs = [IO.File]::GetAttributes($env:HM_BACKUP_LINK)
      if (-not ($attrs -band [IO.FileAttributes]::ReparsePoint)) { exit 1 }
      if (-not ($attrs -band [IO.FileAttributes]::Directory)) { 'file'; exit 0 }
      $kind = [IO.DirectoryInfo]::new($env:HM_BACKUP_LINK).LinkType
    } else {
      $item = Get-Item -Force -LiteralPath $env:HM_BACKUP_LINK
      $kind = $item.LinkType
      if ($kind -eq 'SymbolicLink' -and -not ($item.Attributes -band [IO.FileAttributes]::Directory)) { 'file'; exit 0 }
    }
    if ($kind -eq 'Junction') { 'junction' }
    elseif ($kind -eq 'SymbolicLink') { 'dir' }`;
  const res = runWindowsFileOperation(script, { HM_BACKUP_LINK: file });
  const type = res.stdout?.trim();
  return res.status === 0 && ['junction', 'file', 'dir'].includes(type) ? type : null;
}

// Only the dedicated one-link Doctor snapshot can recreate a symlink. Both the
// destination and its missing referent must still meet the Doctor allowlist.
function restoreDanglingInstructionLink(snapshot, entries, allowedRoots, storeDir, dryRun) {
  const fail = (error) => ({ ok: false, code: 'EACCES', error });
  if (snapshot.entries.length !== 1 || entries.length !== 1 || entries[0].kind !== 'symlink') {
    return fail('Invalid dangling symlink snapshot');
  }
  const { path: file, symlinkTarget: raw, restoreLinkType } = entries[0];
  const root = instructionLinkRoot(file, allowedRoots, { nestedProjects: true });
  if (!root || !path.isAbsolute(file) || path.resolve(file) !== file ||
      !safeDanglingTarget(file, raw, allowedRoots) ||
      classifyPathExclusion(file, { allowedRoots, storeDir }) ||
      classifyPathExclusion(path.resolve(path.dirname(file), raw), { allowedRoots, storeDir }) ||
      (IS_WIN && !['file', 'dir', 'junction'].includes(restoreLinkType))) {
    return fail('Link path or target no longer meets restore safety checks');
  }
  try {
    let dir = root;
    if (!fs.lstatSync(dir).isDirectory()) return fail('Unsafe symlink restore root');
    for (const part of path.relative(root, path.dirname(file)).split(path.sep)) {
      dir = path.join(dir, part);
      if (!fs.lstatSync(dir).isDirectory()) return fail('Unsafe symlink restore ancestor');
    }
    if (fs.lstatSync(file, { throwIfNoEntry: false })) return fail('Restore destination already exists');
    if (!dryRun && !createCheckedInstructionLink(file, raw, root, IS_WIN ? restoreLinkType : undefined)) {
      return fail('Unable to create the link in the checked parent directory');
    }
  } catch (err) {
    return { ok: false, code: err.code || 'EIO', error: 'Unable to restore the dangling symlink' };
  }
  return { ok: true, dryRun, snapshotId: snapshot.id, preRestoreSnapshotId: null,
    restored: [{ path: file, sizeBytes: 0, sha256: null, action: 'create' }], skipped: [] };
}

function restoreBackupSnapshotUnlocked(dirs, id, opts = {}) {
  if (!dirs.exists) {
    return { ok: false, code: 'ENOENT', error: `Snapshot "${String(id ?? '')}" not found` };
  }
  const got = readSnapshotManifestFile(dirs.snapshotsDir, id);
  if (!got.ok) return got;

  const { snapshot } = got;
  const dryRun = Boolean(opts.dryRun);
  const targetPath = opts.targetPath !== undefined && opts.targetPath !== null ? opts.targetPath : undefined;
  const allowedRoots = getAllowedBackupRoots(opts);
  const restoreRoots = getRestoreRoots(allowedRoots);
  const linkEntries = new Map();

  const allowLegacyRemap = snapshot.exactPaths !== true;
  const snapshotEntryKeys = new Set((snapshot.entries || []).map((e) => exactFsKey(e.path)));
  const matchRes = matchSnapshotEntries(snapshot.entries || [], targetPath, id, opts, snapshotEntryKeys, allowLegacyRemap);
  if (!matchRes.ok) return matchRes;
  if (snapshot.trigger === `auto:${DANGLING_BACKUP_ACTION}`) {
    return restoreDanglingInstructionLink(snapshot, matchRes.entries, allowedRoots, dirs.storeDir, dryRun);
  }

  const verifiedPlan = [];
  const skipped = [];
  const seenResolvedTargets = new Set();

  // Pass 1: Pre-flight safety & SHA-256 verification without retaining buffers
  for (const entry of matchRes.entries) {
    const mappedPath = allowLegacyRemap
      ? remapLegacyConfigEntryPath(entry.path, opts, snapshotEntryKeys)
      : entry.path;
    const recovery = entry.kind === 'symlink' && snapshot.trigger === 'pre-restore' &&
      ['file', 'dir', 'junction'].includes(entry.recoveryType) ? entry : null;
    if (entry.kind === 'symlink' && !recovery) {
      skipped.push({ path: mappedPath, reason: 'symlink-not-restored' });
      continue;
    }
    if (entry.kind !== 'file' && entry.kind !== 'absent' && !recovery) {
      skipped.push({ path: mappedPath, reason: 'unsupported-kind' });
      continue;
    }

    const absTarget = path.resolve(mappedPath);
    if (isWriteLockPath(absTarget)) {
      return { ok: false, code: 'EINVAL', error: 'Restore target is reserved for the atomic write lock.', path: absTarget };
    }
    const normTargetKey = exactFsKey(absTarget);
    if (seenResolvedTargets.has(normTargetKey)) {
      return {
        ok: false,
        code: 'EAMBIGUOUS',
        error: `Restore aborted: duplicate resolved restore destination "${absTarget}" in snapshot ${id}`,
        path: absTarget,
      };
    }
    seenResolvedTargets.add(normTargetKey);
    let destination;
    if (entry.kind === 'absent') {
      const excl = classifyPathExclusion(absTarget, { allowedRoots, storeDir: dirs.storeDir });
      if (excl !== null) {
        return { ok: false, code: 'EACCES', error: `Refused to restore excluded target "${absTarget}" (${excl})`, path: absTarget };
      }
      if (!validCreationPath(snapshot.trigger, absTarget) || snapshot.exactPaths !== true) {
        return { ok: false, code: 'ECORRUPT', error: 'Unrecognized Doctor creation receipt' };
      }
      const live = checkCreatedFile(entry, readFileSingleFdForBackup, MAX_FILE_BYTES, resolveClosestPhysicalPath);
      if (!live.ok) return live;
      if (live.missing) skipped.push({ path: absTarget, reason: 'already-absent' });
      else verifiedPlan.push({ ...entry, liveExists: true });
      continue;
    }

    try {
      destination = planRestorePath(absTarget, restoreRoots, dirs.storeDir, recovery, linkEntries);
      if (recovery) {
        verifiedPlan.push({ path: absTarget, ...destination, sizeBytes: 0, sha256: null });
        continue;
      }
    } catch (err) {
      return { ok: false, code: err?.code || 'EIO', error: err.message, path: absTarget };
    }

    const verified = readAndVerifyBlob(dirs.storeDir, entry.sha256, MAX_FILE_BYTES, { keepBuffer: false });
    if (!verified.ok) {
      return {
        ok: false,
        code: 'ECORRUPT',
        error: `Restore aborted: ${verified.error}`,
        corruptedPath: absTarget,
      };
    }

    verifiedPlan.push({
      path: absTarget,
      sha256: entry.sha256,
      sizeBytes: verified.sizeBytes,
      mode: (Number(entry.mode) & 0o777) || 0o600,
      ...destination,
    });
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      snapshotId: id,
      preRestoreSnapshotId: null,
      restored: verifiedPlan.map((p) => ({
        path: p.path,
        sizeBytes: p.sizeBytes,
        sha256: p.sha256,
        action: p.kind === 'absent' ? 'remove' : p.action,
        ...(p.link ? { detachLink: p.link.path } : {}),
      })),
      skipped,
    };
  }

  // Pass 2: Pre-restore snapshot with requiredPaths completeness check BEFORE publishing (Round 3 M10)
  // and deferred retention pruning until Pass 3 completes (Round 2 H1).
  let preRestoreSnapshotId = null;
  const preCapturedHashByPath = new Map();
  const existingLivePaths = verifiedPlan.filter((p) => p.liveExists).map((p) => p.path);
  const recoveryLinks = getRecoveryLinks(verifiedPlan);
  if (existingLivePaths.length || recoveryLinks.length) {
    const preRes = createBackupSnapshotUnlocked(dirs, {
      ...opts,
      trigger: 'pre-restore',
      note: `Pre-restore safety snapshot before restoring ${id}`,
      targets: existingLivePaths,
      fileTargets: existingLivePaths,
      requiredPaths: existingLivePaths,
      skipPrune: true,
    }, recoveryLinks);
    if (!preRes.ok) {
      return {
        ok: false,
        code: 'EPREBACKUP',
        error:
          preRes.code === 'EPREBACKUP'
            ? `Restore aborted: ${preRes.error}`
            : `Restore aborted: failed to create pre-restore safety snapshot: ${preRes.error || 'unknown error'}`,
        ...(Array.isArray(preRes.missingPaths) ? { missingPaths: preRes.missingPaths } : {}),
        preRestoreSnapshotId: null,
      };
    }
    preRestoreSnapshotId = preRes.snapshot.id;
    for (const e of preRes.snapshot.entries || []) {
      if (e?.kind === 'file' && typeof e.sha256 === 'string') {
        preCapturedHashByPath.set(exactFsKey(e.path), e.sha256);
      }
    }
  }

  // Pass 3: Read/verify and write ONE blob at a time; return structured partial restore details on any error (Round 3 M9)
  const restored = [];
  const makePartialFailure = (code, error, failedPath, extra = {}) => ({
    ok: false,
    code,
    error,
    failedPath,
    restored,
    preRestoreSnapshotId,
    preRestoreBackupId: preRestoreSnapshotId,
    ...extra,
  });

  const replacedLinks = new Set();
  for (const item of verifiedPlan) {
    if (item.kind === 'absent') {
      if (classifyPathExclusion(item.path, { allowedRoots, storeDir: dirs.storeDir }) !== null ||
          preCapturedHashByPath.get(exactFsKey(item.path)) !== item.createdSha256) {
        return makePartialFailure('ECONFLICT', 'Restore refused because the target changed.', item.path);
      }
      const undone = undoCreation(item, readFileSingleFdForBackup, MAX_FILE_BYTES, resolveClosestPhysicalPath);
      if (!undone.ok) return makePartialFailure(undone.code, undone.error, item.path);
      restored.push({ path: item.path, sizeBytes: 0, sha256: null, action: 'remove' });
      continue;
    }

    const blob = item.recovery ? { ok: true, buffer: Buffer.alloc(0) } : readAndVerifyBlob(dirs.storeDir, item.sha256, MAX_FILE_BYTES, { keepBuffer: true });
    if (!blob.ok) {
      return makePartialFailure('ECORRUPT', `Restore aborted during write: ${blob.error}`, item.path, {
        corruptedPath: item.path,
      });
    }

    try {
      commitRestoreItem(item, blob.buffer, preCapturedHashByPath, replacedLinks);
      if (item.link) replacedLinks.add(item.link.key);
    } catch (err) {
      return makePartialFailure(err.code || 'EIO', err.message, item.path);
    }

    restored.push({
      path: item.path,
      sizeBytes: blob.buffer.length,
      sha256: item.sha256,
      action: item.action,
    });
  }

  let retentionWarning = null;
  if (preRestoreSnapshotId && !opts.skipPrune) {
    const pruneRes = pruneBackupStoreUnlocked(dirs, {
      ...opts,
      keepSnapshotIds: [id, preRestoreSnapshotId],
    });
    if (pruneRes && !pruneRes.ok) {
      retentionWarning = pruneRes.error || 'Retention prune could not complete cleanly';
    }
  }

  return {
    ok: true,
    dryRun: false,
    snapshotId: id,
    preRestoreSnapshotId,
    restored,
    skipped,
    ...(retentionWarning ? { retentionWarning } : {}),
  };
}

/**
 * Restore all or selected files from a snapshot.
 *
 * @feature backup-store
 * @feature config-writes
 * @boundary Restores files atomically after a safety snapshot. Replaces destination links and junctions before writing and excludes protected auth paths.
 */
export function restoreBackupSnapshot(id, opts = {}) {
  if (opts.targetPath !== undefined && opts.targetPath !== null && (typeof opts.targetPath !== 'string' || !opts.targetPath.trim())) {
    return { ok: false, code: 'EINVAL', error: 'Restore target path cannot be empty or whitespace' };
  }
  const storeDir = getBackupStoreDir(opts);
  return withBackupStoreLock(storeDir, (dirs) => restoreBackupSnapshotUnlocked(dirs, id, opts), {
    create: false,
    hasExplicitStoreOverride: hasExplicitBackupStoreOverride(opts),
    lockTimeoutMs: opts.lockTimeoutMs,
    staleLockMs: opts.staleLockMs,
  });
}

async function restoreBackupSnapshotUnlockedAsync(dirs, id, opts = {}) {
  const signal = opts?.signal || null;
  if (signal?.aborted) {
    return { ok: false, code: 'EABORTED', error: 'Backup restore cancelled' };
  }
  if (!dirs.exists) {
    return { ok: false, code: 'ENOENT', error: `Snapshot "${String(id ?? '')}" not found` };
  }
  const got = await readSnapshotManifestFileAsync(dirs.snapshotsDir, id);
  if (signal?.aborted) {
    return { ok: false, code: 'EABORTED', error: 'Backup restore cancelled' };
  }
  if (!got.ok) return got;

  const { snapshot } = got;
  const dryRun = Boolean(opts.dryRun);
  const targetPath = opts.targetPath !== undefined && opts.targetPath !== null ? opts.targetPath : undefined;
  const allowedRoots = getAllowedBackupRoots(opts);
  const restoreRoots = getRestoreRoots(allowedRoots);
  const linkEntries = new Map();

  const allowLegacyRemap = snapshot.exactPaths !== true;
  const snapshotEntryKeys = new Set((snapshot.entries || []).map((e) => exactFsKey(e.path)));
  const matchRes = matchSnapshotEntries(snapshot.entries || [], targetPath, id, opts, snapshotEntryKeys, allowLegacyRemap);
  if (!matchRes.ok) return matchRes;
  if (snapshot.trigger === `auto:${DANGLING_BACKUP_ACTION}`) {
    return restoreDanglingInstructionLink(snapshot, matchRes.entries, allowedRoots, dirs.storeDir, dryRun);
  }

  const verifiedPlan = [];
  const skipped = [];
  const seenResolvedTargets = new Set();

  // Pass 1: Pre-flight safety & async SHA-256 verification without retaining buffers
  for (const entry of matchRes.entries) {
    await yieldAsyncTick(signal);
    if (signal?.aborted) {
      return { ok: false, code: 'EABORTED', error: 'Backup restore cancelled' };
    }
    const mappedPath = allowLegacyRemap
      ? remapLegacyConfigEntryPath(entry.path, opts, snapshotEntryKeys)
      : entry.path;
    const recovery = entry.kind === 'symlink' && snapshot.trigger === 'pre-restore' &&
      ['file', 'dir', 'junction'].includes(entry.recoveryType) ? entry : null;
    if (entry.kind === 'symlink' && !recovery) {
      skipped.push({ path: mappedPath, reason: 'symlink-not-restored' });
      continue;
    }
    if (entry.kind !== 'file' && entry.kind !== 'absent' && !recovery) {
      skipped.push({ path: mappedPath, reason: 'unsupported-kind' });
      continue;
    }

    const absTarget = path.resolve(mappedPath);
    if (isWriteLockPath(absTarget)) {
      return { ok: false, code: 'EINVAL', error: 'Restore target is reserved for the atomic write lock.', path: absTarget };
    }
    const normTargetKey = exactFsKey(absTarget);
    if (seenResolvedTargets.has(normTargetKey)) {
      return {
        ok: false,
        code: 'EAMBIGUOUS',
        error: `Restore aborted: duplicate resolved restore destination "${absTarget}" in snapshot ${id}`,
        path: absTarget,
      };
    }
    seenResolvedTargets.add(normTargetKey);
    let destination;
    if (entry.kind === 'absent') {
      const excl = classifyPathExclusion(absTarget, { allowedRoots, storeDir: dirs.storeDir });
      if (excl !== null) {
        return { ok: false, code: 'EACCES', error: `Refused to restore excluded target "${absTarget}" (${excl})`, path: absTarget };
      }
      if (!validCreationPath(snapshot.trigger, absTarget) || snapshot.exactPaths !== true) {
        return { ok: false, code: 'ECORRUPT', error: 'Unrecognized Doctor creation receipt' };
      }
      const live = checkCreatedFile(entry, readFileSingleFdForBackup, MAX_FILE_BYTES, resolveClosestPhysicalPath);
      if (!live.ok) return live;
      if (live.missing) skipped.push({ path: absTarget, reason: 'already-absent' });
      else verifiedPlan.push({ ...entry, liveExists: true });
      continue;
    }

    try {
      destination = planRestorePath(absTarget, restoreRoots, dirs.storeDir, recovery, linkEntries);
      if (recovery) {
        verifiedPlan.push({ path: absTarget, ...destination, sizeBytes: 0, sha256: null });
        continue;
      }
    } catch (err) {
      return { ok: false, code: err?.code || 'EIO', error: err.message, path: absTarget };
    }

    const verified = await readAndVerifyBlobAsync(dirs.storeDir, entry.sha256, MAX_FILE_BYTES, { keepBuffer: false });
    if (!verified.ok) {
      return {
        ok: false,
        code: 'ECORRUPT',
        error: `Restore aborted: ${verified.error}`,
        corruptedPath: absTarget,
      };
    }

    verifiedPlan.push({
      path: absTarget,
      sha256: entry.sha256,
      sizeBytes: verified.sizeBytes,
      mode: (Number(entry.mode) & 0o777) || 0o600,
      ...destination,
    });
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      snapshotId: id,
      preRestoreSnapshotId: null,
      restored: verifiedPlan.map((p) => ({
        path: p.path,
        sizeBytes: p.sizeBytes,
        sha256: p.sha256,
        action: p.kind === 'absent' ? 'remove' : p.action,
        ...(p.link ? { detachLink: p.link.path } : {}),
      })),
      skipped,
    };
  }

  // Pass 2: Pre-restore safety snapshot (async/non-blocking)
  let preRestoreSnapshotId = null;
  const preCapturedHashByPath = new Map();
  const existingLivePaths = verifiedPlan.filter((p) => p.liveExists).map((p) => p.path);
  const recoveryLinks = getRecoveryLinks(verifiedPlan);
  if (existingLivePaths.length || recoveryLinks.length) {
    const preRes = await createBackupSnapshotUnlockedAsync(dirs, {
      ...opts,
      trigger: 'pre-restore',
      note: `Pre-restore safety snapshot before restoring ${id}`,
      targets: existingLivePaths,
      fileTargets: existingLivePaths,
      requiredPaths: existingLivePaths,
      skipPrune: true,
    }, recoveryLinks);
    if (!preRes.ok) {
      return {
        ok: false,
        code: preRes.code === 'EABORTED' ? 'EABORTED' : 'EPREBACKUP',
        error:
          preRes.code === 'EABORTED'
            ? preRes.error
            : preRes.code === 'EPREBACKUP'
              ? `Restore aborted: ${preRes.error}`
              : `Restore aborted: failed to create pre-restore safety snapshot: ${preRes.error || 'unknown error'}`,
        ...(Array.isArray(preRes.missingPaths) ? { missingPaths: preRes.missingPaths } : {}),
        preRestoreSnapshotId: null,
      };
    }
    preRestoreSnapshotId = preRes.snapshot.id;
    for (const e of preRes.snapshot.entries || []) {
      if (e?.kind === 'file' && typeof e.sha256 === 'string') {
        preCapturedHashByPath.set(exactFsKey(e.path), e.sha256);
      }
    }
  }

  // Pass 3: Read/verify and write ONE blob at a time, yielding between entries
  const restored = [];
  const makePartialFailure = (code, error, failedPath, extra = {}) => ({
    ok: false,
    code,
    error,
    failedPath,
    restored,
    preRestoreSnapshotId,
    preRestoreBackupId: preRestoreSnapshotId,
    ...extra,
  });

  const replacedLinks = new Set();
  for (const item of verifiedPlan) {
    await yieldAsyncTick(signal);
    if (signal?.aborted) {
      return makePartialFailure('EABORTED', 'Backup restore cancelled', item.path);
    }

    if (item.kind === 'absent') {
      if (classifyPathExclusion(item.path, { allowedRoots, storeDir: dirs.storeDir }) !== null ||
          preCapturedHashByPath.get(exactFsKey(item.path)) !== item.createdSha256) {
        return makePartialFailure('ECONFLICT', 'Restore refused because the target changed.', item.path);
      }
      const undone = undoCreation(item, readFileSingleFdForBackup, MAX_FILE_BYTES, resolveClosestPhysicalPath);
      if (!undone.ok) return makePartialFailure(undone.code, undone.error, item.path);
      restored.push({ path: item.path, sizeBytes: 0, sha256: null, action: 'remove' });
      continue;
    }

    const blob = item.recovery ? { ok: true, buffer: Buffer.alloc(0) } : await readAndVerifyBlobAsync(dirs.storeDir, item.sha256, MAX_FILE_BYTES, { keepBuffer: true });
    if (signal?.aborted) return makePartialFailure('EABORTED', 'Backup restore cancelled', item.path);
    if (!blob.ok) {
      return makePartialFailure('ECORRUPT', `Restore aborted during write: ${blob.error}`, item.path, {
        corruptedPath: item.path,
      });
    }

    // Validate physical parent containment AFTER async decompression and BEFORE creating directories
    try {
      await commitRestoreItem(item, blob.buffer, preCapturedHashByPath, replacedLinks, true);
      if (item.link) replacedLinks.add(item.link.key);
    } catch (err) {
      return makePartialFailure(err.code || 'EIO', err.message, item.path);
    }

    restored.push({
      path: item.path,
      sizeBytes: blob.buffer.length,
      sha256: item.sha256,
      action: item.action,
    });
  }

  let retentionWarning = null;
  if (preRestoreSnapshotId && !opts.skipPrune) {
    await yieldAsyncTick(null);
    const pruneRes = await pruneBackupStoreUnlockedAsync(dirs, {
      ...opts,
      keepSnapshotIds: [id, preRestoreSnapshotId],
    });
    if (pruneRes && !pruneRes.ok) {
      retentionWarning = pruneRes.error || 'Retention prune could not complete cleanly';
    }
  }

  return {
    ok: true,
    dryRun: false,
    snapshotId: id,
    preRestoreSnapshotId,
    restored,
    skipped,
    ...(retentionWarning ? { retentionWarning } : {}),
  };
}

export async function restoreBackupSnapshotAsync(id, opts = {}) {
  if (opts.targetPath !== undefined && opts.targetPath !== null && (typeof opts.targetPath !== 'string' || !opts.targetPath.trim())) {
    return { ok: false, code: 'EINVAL', error: 'Restore target path cannot be empty or whitespace' };
  }
  const storeDir = getBackupStoreDir(opts);
  return withBackupStoreLockAsync(
    storeDir,
    async (dirs) => restoreBackupSnapshotUnlockedAsync(dirs, id, opts),
    {
      create: false,
      hasExplicitStoreOverride: hasExplicitBackupStoreOverride(opts),
      lockTimeoutMs: opts.lockTimeoutMs,
      staleLockMs: opts.staleLockMs,
      signal: opts.signal,
    }
  );
}

/** Pin (or unpin) a snapshot so retention never removes it (#259). */
export function setBackupSnapshotPinned(id, pinned, opts = {}) {
  if (!isValidSnapshotId(id)) {
    return { ok: false, code: 'EINVAL', error: `Invalid snapshot ID "${String(id ?? '')}"` };
  }
  return withBackupStoreLock(
    getBackupStoreDir(opts),
    (dirs) => {
      if (!dirs.exists) return { ok: false, code: 'ENOENT', error: `Snapshot "${id}" not found` };
      const got = readSnapshotManifestFile(dirs.snapshotsDir, id);
      if (!got.ok) return got;
      try {
        const next = { ...got.snapshot, pinned: Boolean(pinned) };
        const payload = JSON.stringify(next, null, 2) + '\n';
        const limit = Number(opts.maxManifestBytes) > 0 ? Number(opts.maxManifestBytes) : MAX_MANIFEST_BYTES;
        if (Buffer.byteLength(payload, 'utf8') > limit) {
          return { ok: false, code: 'EMANIFESTSIZE', error: `Snapshot "${id}" manifest is too large to pin` };
        }
        writeFileAtomicSecure(got.filePath, payload, 0o600);
      } catch (err) {
        return { ok: false, code: err?.code || 'EIO', error: err?.message || String(err) };
      }
      return { ok: true, id, pinned: Boolean(pinned) };
    },
    {
      create: false,
      hasExplicitStoreOverride: hasExplicitBackupStoreOverride(opts),
      lockTimeoutMs: opts.lockTimeoutMs,
      staleLockMs: opts.staleLockMs,
    }
  );
}

/**
 * Run `fn` under the store lock without waiting: `{ ok: false, code: 'ELOCKED' }` when another
 * process holds it. `fn` receives `{ dirs, createSnapshot }`; `createSnapshot` reuses the held lock.
 */
export function tryWithBackupStoreLock(opts, fn) {
  return withBackupStoreLockAsync(
    getBackupStoreDir(opts),
    (dirs) => fn({ dirs, createSnapshot: (snapOpts) => createBackupSnapshotUnlockedAsync(dirs, snapOpts) }),
    {
      create: true,
      hasExplicitStoreOverride: hasExplicitBackupStoreOverride(opts),
      lockTimeoutMs: 0,
      signal: opts.signal,
    }
  );
}

/**
 * @feature backup-store
 * @boundary Validates snapshot IDs, rejects symlink targets, deletes snapshot metadata under store lock, and garbage-collects unreferenced blobs.
 */
export function deleteBackupSnapshot(id, opts = {}) {
  if (!isValidSnapshotId(id)) {
    return { ok: false, code: 'EINVAL', error: `Invalid snapshot ID "${String(id ?? '')}"` };
  }
  const storeDir = getBackupStoreDir(opts);
  return withBackupStoreLock(
    storeDir,
    (dirs) => {
      if (!dirs.exists) {
        return { ok: false, code: 'ENOENT', error: `Snapshot "${id}" not found` };
      }
      const snapPath = path.join(dirs.snapshotsDir, `${id}.json`);
      try {
        const lst = fs.lstatSync(snapPath);
        if (lst.isSymbolicLink() || !lst.isFile()) {
          return { ok: false, code: 'EACCES', error: `Refused to delete non-file or symlink snapshot "${id}"` };
        }
        fs.unlinkSync(snapPath);
      } catch (err) {
        if (err?.code === 'ENOENT') {
          return { ok: false, code: 'ENOENT', error: `Snapshot "${id}" not found` };
        }
        return { ok: false, code: err?.code || 'EIO', error: err?.message || String(err) };
      }

      const loaded = loadAllSnapshotsDetailed(dirs.snapshotsDir);
      if (!loaded.ok) {
        const { totalBytes } = scanBlobSizes(dirs.blobsDir);
        return {
          ok: true,
          id,
          removedBlobs: 0,
          freedBytes: 0,
          remainingSnapshots: loaded.records.length,
          totalBlobBytes: totalBytes,
          gcSkipped: true,
          scanErrors: loaded.scanErrors,
        };
      }
      const gc = gcUnreferencedBlobs(dirs.blobsDir, loaded.records);
      const warning = joinGcWarning('', gc.errors);
      return {
        ok: true,
        id,
        ...(warning ? { warning } : {}),
        gcErrors: gc.errors,
        removedBlobs: gc.removedBlobs,
        freedBytes: gc.freedBytes,
        remainingSnapshots: loaded.records.length,
        totalBlobBytes: gc.remainingBytes,
        gcSkipped: false,
        scanErrors: [],
      };
    },
    {
      create: false,
      hasExplicitStoreOverride: hasExplicitBackupStoreOverride(opts),
      lockTimeoutMs: opts.lockTimeoutMs,
      staleLockMs: opts.staleLockMs,
    }
  );
}

const EXPORT_FORMAT_VERSION = 1;
const MAX_EXPORT_REDACT_CHARS = 256 * 1024;

/**
 * Replace a home-directory prefix with `~` so a shared manifest does not name the local user.
 *
 * @param {string} p
 * @param {string} homeDir
 * @returns {string}
 */
function tildeHomePath(p, homeDir) {
  const value = String(p ?? '');
  if (!homeDir) return value;
  const home = homeDir.replace(/[\\/]+$/, '');
  const cmp = IS_WIN ? (x) => x.toLowerCase().replace(/\\/g, '/') : (x) => x;
  if (cmp(value) === cmp(home)) return '~';
  const prefix = cmp(value.slice(0, home.length + 1));
  if (prefix === cmp(`${home}/`) || prefix === cmp(`${home}\\`)) return `~/${value.slice(home.length + 1).replace(/\\/g, '/')}`;
  return value;
}

/**
 * Redact one exported file: structural env/header/secret-key masking, then the regex secret and home-path scrub.
 * Content that cannot be redacted completely and validly is refused, never written.
 *
 * @param {Buffer} buf
 * @param {string} entryPath
 * @param {string} homeDir
 * @returns {{ ok: true, buffer: Buffer, redacted: boolean } | { ok: false, reason: string }}
 */
function redactExportBuffer(buf, entryPath, homeDir) {
  if (isBinaryBuffer(buf)) return { ok: false, reason: 'binary-not-redactable' };
  const text = buf.toString('utf8');
  // The regex scrub keeps only the tail of very large inputs: refuse rather than truncate.
  if (text.length > MAX_EXPORT_REDACT_CHARS) return { ok: false, reason: 'too-large-to-redact' };
  const format = inferStructuredFormat(entryPath, text);
  const masked = maskStructuredSecrets(text, { format });
  const out = redactSecretsText(masked.text, { homeDir });
  if (format === 'json') {
    let validBefore = true;
    try {
      parseJsoncWithSpans(text);
    } catch {
      validBefore = false;
    }
    if (validBefore) {
      try {
        parseJsoncWithSpans(out);
      } catch {
        return { ok: false, reason: 'redaction-invalid-json' };
      }
    }
  }
  return { ok: true, buffer: Buffer.from(out, 'utf8'), redacted: out !== text };
}

function encodeExportSegment(seg) {
  return seg.replace(/[%\\/:*?"<>|\x00-\x1f]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);
}

function mapEntryToExportRelPath(entryPath, { homeDir, configDir, platform = process.platform }) {
  const isWinSource = platform === 'win32' || /^[A-Za-z]:[\\/]/.test(entryPath);
  const splitRe = isWinSource ? /[\\/]+/ : /\/+/;
  const sanitizeSegs = (rawRel) =>
    rawRel
      .split(splitRe)
      .filter((s) => s && s !== '.' && s !== '..')
      .map(encodeExportSegment);

  // Preserve literal POSIX backslashes when mapping paths from POSIX snapshots (Round 3 M16)
  if (!isWinSource && entryPath.startsWith('/')) {
    const stripPrefix = (full, base) => {
      if (!base) return null;
      const basePosix = base.replace(/\/+$/, '');
      if (full === basePosix) return '';
      if (full.startsWith(`${basePosix}/`)) return full.slice(basePosix.length + 1);
      return null;
    };
    const relCfg = stripPrefix(entryPath, configDir);
    if (relCfg !== null) {
      const segs = sanitizeSegs(relCfg);
      if (segs.length > 0) return path.join('config', ...segs);
    }
    const relHome = stripPrefix(entryPath, homeDir);
    if (relHome !== null) {
      const segs = sanitizeSegs(relHome);
      if (segs.length > 0) return path.join('home', ...segs);
    }
    const restSegs = sanitizeSegs(entryPath.slice(1));
    return path.join('root', ...restSegs);
  }

  const abs = path.resolve(entryPath);
  if (configDir && isPathInsideOrEqual(abs, configDir)) {
    const rel = path.relative(configDir, abs);
    const segs = sanitizeSegs(rel);
    if (segs.length > 0) return path.join('config', ...segs);
  }
  if (homeDir && isPathInsideOrEqual(abs, homeDir)) {
    const rel = path.relative(homeDir, abs);
    const segs = sanitizeSegs(rel);
    if (segs.length > 0) return path.join('home', ...segs);
  }

  const parsed = path.parse(abs);
  const driveTag = /^[A-Za-z]:/.test(parsed.root) ? `drive_${parsed.root[0].toLowerCase()}` : 'root';
  const restSegs = sanitizeSegs(abs.slice(parsed.root.length));
  return path.join(driveTag, ...restSegs);
}

function validateAncestorsNoSymlinkEscape(targetDir, rootDir) {
  const realRoot = fs.realpathSync(rootDir);
  const rel = path.relative(realRoot, targetDir);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return { ok: false, error: `Export path escapes destination directory: ${targetDir}` };
  }
  if (!rel) return { ok: true };

  let cur = realRoot;
  const splitRe = IS_WIN ? /[\\/]+/ : /\/+/;
  for (const seg of rel.split(splitRe).filter(Boolean)) {
    cur = path.join(cur, seg);
    try {
      const lst = fs.lstatSync(cur);
      if (lst.isSymbolicLink()) {
        return { ok: false, error: `Refused symlinked export ancestor directory: ${cur}` };
      }
      if (!lst.isDirectory()) {
        return { ok: false, error: `Export ancestor is not a directory: ${cur}` };
      }
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return { ok: true };
      }
      return { ok: false, error: err?.message || String(err) };
    }
  }
  return { ok: true };
}

/**
 * @feature backup-store
 * @boundary Exports snapshot contents to a validated local directory while rejecting UNC/root/home/symlink-escape destinations.
 */
export function exportBackupSnapshot(id, destDir, opts = {}) {
  const redact = Boolean(opts.redact);
  if (typeof destDir !== 'string' || !destDir.trim()) {
    return { ok: false, code: 'EINVAL', error: 'Export destination directory is required' };
  }
  if (isRemoteOrWslUncPath(destDir)) {
    return { ok: false, code: 'EACCES', error: 'Refused to export to remote/UNC path' };
  }

  const absDest = path.resolve(destDir.trim());
  if (isWriteLockPath(absDest)) return { ok: false, code: 'EINVAL', error: 'Export destination is reserved for the atomic write lock.' };
  const rootParsed = path.parse(absDest).root;
  const homeDir = path.resolve(opts.homeDir || os.homedir());
  const configDir = resolveBackupConfigDir(opts);

  if (exactFsKey(absDest) === exactFsKey(rootParsed) || exactFsKey(absDest) === exactFsKey(homeDir)) {
    return { ok: false, code: 'EACCES', error: 'Refused to export directly into filesystem root or home directory' };
  }

  try {
    const lst = fs.lstatSync(absDest);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      return { ok: false, code: 'EACCES', error: 'Export destination must be a non-symlink directory' };
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      return { ok: false, code: err?.code || 'EIO', error: err?.message || String(err) };
    }
  }

  const storeDir = getBackupStoreDir(opts);
  return withBackupStoreLock(
    storeDir,
    (dirs) => {
      if (!dirs.exists) {
        return { ok: false, code: 'ENOENT', error: `Snapshot "${String(id ?? '')}" not found` };
      }
      const got = readSnapshotManifestFile(dirs.snapshotsDir, id);
      if (!got.ok) return got;

      const { snapshot } = got;
      const plan = [];
      const skipped = [];
      const seenExportPaths = new Set();

      for (const entry of snapshot.entries || []) {
        if (entry.kind !== 'file') {
          skipped.push({ path: entry.path, reason: 'symlink-not-exported' });
          continue;
        }
        const verified = readAndVerifyBlob(dirs.storeDir, entry.sha256, MAX_FILE_BYTES, { keepBuffer: false });
        if (!verified.ok) {
          return { ok: false, code: 'ECORRUPT', error: `Export aborted: ${verified.error}`, corruptedPath: entry.path };
        }
        const relPath = mapEntryToExportRelPath(entry.path, {
          homeDir,
          configDir,
          platform: snapshot.platform || process.platform,
        });
        const outPath = path.resolve(absDest, relPath);
        if (isWriteLockPath(outPath)) {
          return { ok: false, code: 'EINVAL', error: 'Export target is reserved for the atomic write lock.', path: outPath };
        }
        if (!isPathInsideOrEqual(outPath, absDest) || exactFsKey(outPath) === exactFsKey(absDest)) {
          return { ok: false, code: 'EACCES', error: `Export path traversal blocked for "${entry.path}"` };
        }
        const exportKey = exactFsKey(outPath);
        if (seenExportPaths.has(exportKey)) {
          return {
            ok: false,
            code: 'ECOLLISION',
            error: `Export filename collision at "${relPath}" for "${entry.path}"`,
          };
        }
        seenExportPaths.add(exportKey);

        plan.push({
          originalPath: entry.path,
          relPath,
          sha256: entry.sha256,
          mode: (Number(entry.mode) & 0o777) || 0o600,
        });
      }

      fs.mkdirSync(absDest, { recursive: true, mode: 0o700 });
      const destPost = fs.lstatSync(absDest);
      if (destPost.isSymbolicLink() || !destPost.isDirectory()) {
        return { ok: false, code: 'EACCES', error: 'Export destination must be a non-symlink directory' };
      }
      const realDest = fs.realpathSync(absDest);

      const exported = [];
      /** @type {Array<{ path: string, relPath: string, sha256: string }>} */
      const exportFiles = [];
      for (const item of plan) {
        const outPath = path.resolve(realDest, item.relPath);
        const outParent = path.dirname(outPath);
        const ancCheck = validateAncestorsNoSymlinkEscape(outParent, realDest);
        if (!ancCheck.ok) {
          return { ok: false, code: 'EACCES', error: ancCheck.error };
        }
        fs.mkdirSync(outParent, { recursive: true });
        const realParent = fs.realpathSync(outParent);
        if (!isPathInsideOrEqual(realParent, realDest)) {
          return { ok: false, code: 'EACCES', error: `Refused symlinked export subdirectory: ${outParent}` };
        }
        try {
          const lst = fs.lstatSync(outPath);
          if (lst.isSymbolicLink() || lst.isDirectory()) {
            return { ok: false, code: 'EACCES', error: `Refused to overwrite symlink/directory at ${outPath}` };
          }
        } catch (err) {
          if (err?.code !== 'ENOENT') throw err;
        }

        const blob = readAndVerifyBlob(dirs.storeDir, item.sha256, MAX_FILE_BYTES, { keepBuffer: true });
        if (!blob.ok) {
          return { ok: false, code: 'ECORRUPT', error: `Export aborted during write: ${blob.error}`, corruptedPath: item.originalPath };
        }
        let outBuf = blob.buffer;
        let wasRedacted = false;
        if (redact) {
          const red = redactExportBuffer(blob.buffer, item.originalPath, homeDir);
          if (red.ok === false) {
            skipped.push({ path: item.originalPath, reason: red.reason });
            continue;
          }
          outBuf = red.buffer;
          wasRedacted = red.redacted;
        }
        // Owner-only permissions: an unredacted export holds the same secrets as the live configs.
        writeFileAtomicSecure(outPath, outBuf, item.mode & 0o700 || 0o600);
        exported.push({
          originalPath: item.originalPath,
          exportedPath: outPath,
          sizeBytes: outBuf.length,
          ...(redact ? { redacted: wasRedacted } : {}),
        });
        exportFiles.push({
          path: redact ? tildeHomePath(item.originalPath, homeDir) : item.originalPath,
          relPath: item.relPath.split(path.sep).join('/'),
          sha256: crypto.createHash('sha256').update(outBuf).digest('hex'),
        });
      }

      const manifestOut = path.join(realDest, 'manifest.json');
      try {
        const lst = fs.lstatSync(manifestOut);
        if (lst.isSymbolicLink() || lst.isDirectory()) {
          return { ok: false, code: 'EACCES', error: `Refused to overwrite symlink/directory at ${manifestOut}` };
        }
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
      const exportInfo = { formatVersion: EXPORT_FORMAT_VERSION, redacted: redact, files: exportFiles };
      const manifestPayload = redact
        ? {
            // A redacted export is for sharing: no home paths, notes or original hashes.
            schema: snapshot.schema,
            id: snapshot.id,
            createdAt: snapshot.createdAt,
            trigger: snapshot.trigger,
            platform: snapshot.platform,
            hmVersion: snapshot.hmVersion,
            entries: (snapshot.entries || []).map((e) => ({ path: tildeHomePath(e.path, homeDir), kind: e.kind })),
            export: exportInfo,
          }
        : { ...snapshot, export: exportInfo };
      writeFileAtomicSecure(manifestOut, JSON.stringify(manifestPayload, null, 2) + '\n', 0o600);

      return {
        ok: true,
        snapshotId: id,
        destDir: realDest,
        manifestPath: manifestOut,
        redacted: redact,
        ...(redact
          ? {}
          : {
              warning:
                'Exported files are unredacted plaintext and can contain API keys, tokens and other secrets. Use --redact for a copy you can share.',
            }),
        exported,
        skipped,
      };
    },
    {
      create: false,
      hasExplicitStoreOverride: hasExplicitBackupStoreOverride(opts),
      lockTimeoutMs: opts.lockTimeoutMs,
      staleLockMs: opts.staleLockMs,
    }
  );
}

/**
 * @param {unknown} rel
 * @returns {boolean}
 */
function isSafeExportRelPath(rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0') || rel.length > 4096) return false;
  if (rel.startsWith('/') || rel.startsWith('\\') || /^[A-Za-z]:/.test(rel)) return false;
  const segs = rel.split(/[\\/]+/);
  return segs.length > 1 && segs.every((seg) => seg && seg !== '.' && seg !== '..');
}

/**
 * Ingest a directory written by `hm backup export` as a new manual snapshot in the local store.
 * Nothing on the live system is written: restore it later with `hm backup restore <id>`.
 * Refuses redacted exports (a restore would replace live secrets with `[REDACTED]`), files whose
 * bytes do not match the manifest hash, symlinked or escaping paths, and protected auth paths.
 *
 * @param {string} srcDir
 * @param {Record<string, any>} [opts]
 * @feature backup-store
 * @boundary Reads a local export directory without following symlinks, verifies every file hash, and writes blobs and one manifest into the backup store under its lock.
 */
export function importBackupSnapshot(srcDir, opts = {}) {
  if (typeof srcDir !== 'string' || !srcDir.trim()) {
    return { ok: false, code: 'EINVAL', error: 'Import source directory is required' };
  }
  if (isRemoteOrWslUncPath(srcDir)) {
    return { ok: false, code: 'EACCES', error: 'Refused to import from remote/UNC path' };
  }
  const absSrc = path.resolve(srcDir.trim());
  let realSrc;
  try {
    const lst = fs.lstatSync(absSrc);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      return { ok: false, code: 'EACCES', error: 'Import source must be a non-symlink directory' };
    }
    realSrc = fs.realpathSync(absSrc);
  } catch (err) {
    if (err?.code === 'ENOENT') return { ok: false, code: 'ENOENT', error: `Import source directory not found: ${absSrc}` };
    return { ok: false, code: err?.code || 'EIO', error: err?.message || String(err) };
  }

  const read = readFileSingleFdForBackup(path.join(realSrc, 'manifest.json'), MAX_MANIFEST_BYTES);
  if (read.status !== 'file') {
    return {
      ok: false,
      code: read.reason === 'not-found' ? 'ENOENT' : 'EINVAL',
      error: `Import source has no readable manifest.json (${read.status === 'symlink' ? 'symlink' : read.reason})`,
    };
  }
  let manifest;
  try {
    manifest = JSON.parse(read.buffer.toString('utf8'));
  } catch {
    return { ok: false, code: 'ECORRUPT', error: 'Import manifest.json is not valid JSON' };
  }
  if (!manifest || typeof manifest !== 'object' || manifest.schema !== BACKUP_SCHEMA_VERSION || !Array.isArray(manifest.entries)) {
    return { ok: false, code: 'ECORRUPT', error: 'Import manifest.json is not a supported backup export manifest' };
  }
  if (manifest.export?.redacted === true) {
    return {
      ok: false,
      code: 'EREDACTED',
      error: 'Refused to import a redacted export: restoring it would replace live secrets with [REDACTED] placeholders.',
    };
  }
  const homeDir = path.resolve(opts.homeDir || os.homedir());
  const configDir = resolveBackupConfigDir(opts);
  /** @type {Map<string, string>} */
  const relByPath = new Map();
  if (Array.isArray(manifest.export?.files)) {
    for (const f of manifest.export.files) {
      if (!f || typeof f.path !== 'string') continue;
      if (!isSafeExportRelPath(f.relPath)) {
        return { ok: false, code: 'EACCES', error: `Import path traversal blocked for "${f.path}"` };
      }
      relByPath.set(f.path, f.relPath);
    }
  }

  const plan = [];
  const skipped = [];
  const allowedRoots = getAllowedBackupRoots(opts);
  const importStoreDir = getBackupStoreDir(opts);
  for (let i = 0; i < manifest.entries.length; i++) {
    const entry = manifest.entries[i];
    if (!validateManifestEntry(entry)) {
      return { ok: false, code: 'ECORRUPT', error: `Import manifest has a malformed entry at index ${i}` };
    }
    if (entry.kind !== 'file') {
      skipped.push({ path: entry.path, reason: 'symlink-not-imported' });
      continue;
    }
    if (isProtectedBackupAuthPath(entry.path)) {
      skipped.push({ path: entry.path, reason: 'protected-auth' });
      continue;
    }
    // The same root and exclusion rules as capture and restore: a crafted manifest cannot name any path.
    const excl = classifyPathExclusion(entry.path, { allowedRoots, storeDir: importStoreDir });
    if (excl) {
      skipped.push({ path: entry.path, reason: excl });
      continue;
    }
    const relPath =
      relByPath.get(entry.path) ??
      mapEntryToExportRelPath(entry.path, { homeDir, configDir, platform: manifest.platform || process.platform });
    if (!isSafeExportRelPath(relPath)) {
      return { ok: false, code: 'EACCES', error: `Import path traversal blocked for "${entry.path}"` };
    }
    const filePath = path.resolve(realSrc, ...relPath.split(/[\\/]+/));
    if (!isPathInsideOrEqual(filePath, realSrc) || exactFsKey(filePath) === exactFsKey(realSrc)) {
      return { ok: false, code: 'EACCES', error: `Import path traversal blocked for "${entry.path}"` };
    }
    const anc = validateAncestorsNoSymlinkEscape(path.dirname(filePath), realSrc);
    if (!anc.ok) return { ok: false, code: 'EACCES', error: anc.error };
    plan.push({ entry, filePath });
  }
  if (plan.length === 0) {
    return {
      ok: false,
      code: 'ENOTHING',
      error: 'Nothing to import: every entry is a symlink, a protected auth file, or outside the backup roots of this machine.',
      skipped,
    };
  }

  return withBackupStoreLock(
    importStoreDir,
    (dirs) => {
      const maxStoreBytes =
        Number.isFinite(Number(opts.maxStoreBytes)) && Number(opts.maxStoreBytes) > 0
          ? Math.floor(Number(opts.maxStoreBytes))
          : MAX_STORE_BYTES;
      let usedBytes = scanBlobSizes(dirs.blobsDir).totalBytes;
      /** @type {string[]} */
      const createdBlobs = [];
      const abort = (result) => {
        for (const blobPath of createdBlobs) {
          try {
            fs.unlinkSync(blobPath);
          } catch {
            // Best effort: an orphan blob is collected by the next prune.
          }
        }
        return result;
      };
      const entries = [];
      const imported = [];
      for (const { entry, filePath } of plan) {
        const file = readFileSingleFdForBackup(filePath, MAX_FILE_BYTES);
        if (file.status !== 'file') {
          return abort({
            ok: false,
            code: file.status === 'symlink' ? 'EACCES' : 'ENOENT',
            error: `Import aborted: exported file for "${entry.path}" is ${file.status === 'symlink' ? 'a symlink' : `unreadable (${file.reason})`}`,
          });
        }
        const sha256 = crypto.createHash('sha256').update(file.buffer).digest('hex');
        if (sha256 !== entry.sha256) {
          return abort({
            ok: false,
            code: 'ECORRUPT',
            error: `Import aborted: exported file for "${entry.path}" does not match its manifest hash`,
          });
        }
        const blob = writeBlobAtomic(dirs.storeDir, dirs.blobsDir, file.buffer, {
          remainingBudgetBytes: Math.max(0, maxStoreBytes - usedBytes),
        });
        if (!blob.ok) {
          return abort({ ok: false, code: 'ESTORECAP', error: 'Import aborted: the backup store size cap would be exceeded' });
        }
        if (blob.createdNew) {
          createdBlobs.push(blob.blobPath);
          usedBytes += blob.compressedBytes;
        }
        entries.push({
          path: entry.path,
          kind: 'file',
          sha256,
          sizeBytes: file.buffer.length,
          mode: (Number(entry.mode) & 0o777) || 0o600,
          mtimeMs: Number.isFinite(Number(entry.mtimeMs)) ? Math.trunc(Number(entry.mtimeMs)) : 0,
        });
        imported.push({ path: entry.path, sizeBytes: file.buffer.length });
      }

      const sourceId = isValidSnapshotId(manifest.id) ? manifest.id : null;
      const id = generateSnapshotId();
      const snapshot = {
        schema: BACKUP_SCHEMA_VERSION,
        exactPaths: true,
        id,
        createdAt: new Date().toISOString(),
        trigger: 'manual',
        note: sourceId ? `Imported from snapshot ${sourceId}` : 'Imported from backup export',
        platform: typeof manifest.platform === 'string' && /^[a-z0-9]{2,16}$/.test(manifest.platform) ? manifest.platform : process.platform,
        hmVersion: getAppVersion(),
        ...(sourceId ? { importedFrom: sourceId } : {}),
        entries,
        skipped: skipped.map((sk) => ({ path: sk.path, reason: sk.reason })),
      };
      const payload = JSON.stringify(snapshot, null, 2) + '\n';
      if (Buffer.byteLength(payload, 'utf8') > MAX_MANIFEST_BYTES) {
        return abort({ ok: false, code: 'EMANIFESTSIZE', error: 'Imported snapshot manifest exceeds the maximum size' });
      }
      writeFileAtomicSecure(path.join(dirs.snapshotsDir, `${id}.json`), payload, 0o600);
      return { ok: true, snapshotId: id, importedFrom: sourceId, sourceDir: realSrc, imported, skipped };
    },
    {
      create: true,
      hasExplicitStoreOverride: hasExplicitBackupStoreOverride(opts),
      lockTimeoutMs: opts.lockTimeoutMs,
      staleLockMs: opts.staleLockMs,
    }
  );
}
