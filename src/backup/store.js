// Backup store directory validation, legacy migration guard, and exclusive interprocess locking.

import { isPathOrSubtreeWindowsMountInWsl } from '../checked-removal.js';
import fs from 'node:fs';
import path from 'node:path';
import {
  createLockToken,
  isMissingPathError,
  isPidAlive,
  parseLockOwner,
  readRegularFileNoFollowSafe,
  releaseFileLock,
  sleepSyncMs,
  tryCreateLockFile,
} from '../fs-safe.js';
import { resolveClosestPhysicalPath } from '../physical-dir.js';
import { IS_WIN, getConfigDir, getLegacyConfigDir, migrateLegacyAppDirs } from '../platform.js';
import { DEFAULT_LOCK_TIMEOUT_MS, DEFAULT_STALE_LOCK_MS, exactFsKey, sleepAsyncMs } from './constants.js';
import { realpathIfExists } from './policy.js';

/**
 * Validate backup store directories (`backups/`, `backups/blobs/`, `backups/snapshots/`) without following
 * symlinks, handling concurrent `EEXIST` cleanly (Findings #4, #13).
 * @param {string} storeDir
 * @param {{ create?: boolean, isWsl?: boolean, mountsText?: string | null }} [opts]
 */
export function validateBackupStoreDirs(storeDir, { create = false, isWsl, mountsText } = {}) {
  const absStore = path.resolve(storeDir);
  const parentDir = path.dirname(absStore);
  const blobsDir = path.join(absStore, 'blobs');
  const snapshotsDir = path.join(absStore, 'snapshots');
  const mountOpts = { isWsl, mountsText };
  if (isPathOrSubtreeWindowsMountInWsl(parentDir, { ...mountOpts, checkSubtree: false }) || isPathOrSubtreeWindowsMountInWsl(absStore, mountOpts)) return { ok: false, code: 'EACCES', error: `Refused Windows-backed WSL mount for backup store: ${absStore}` };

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
    if (isPathOrSubtreeWindowsMountInWsl(dirPath, mountOpts)) return { ok: false, code: 'EACCES', error: `Refused Windows-backed WSL mount for ${label}: ${dirPath}` };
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
      if (isPathOrSubtreeWindowsMountInWsl(dirPath, mountOpts)) return { ok: false, code: 'EACCES', error: `Refused Windows-backed WSL mount for ${label}: ${dirPath}` };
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

  const sameDir = (a, b) => {
    if (exactFsKey(a) === exactFsKey(b)) return true;
    try {
      const sa = fs.lstatSync(a, { bigint: true });
      const sb = fs.lstatSync(b, { bigint: true });
      return sa.isDirectory() && sb.isDirectory() && sa.ino !== 0n && sa.dev === sb.dev && sa.ino === sb.ino;
    } catch { return false; }
  };
  const realParent = realpathIfExists(parentDir);
  const realStore = realpathIfExists(absStore);
  if (!realParent || !realStore || !sameDir(realStore, path.join(realParent, path.basename(absStore)))) {
    return { ok: false, code: 'EACCES', error: `Backup store resolved outside expected config directory: ${absStore}` };
  }

  const bCheck = checkOrCreateDir(blobsDir, 'backup blobs directory');
  if (!bCheck.ok) return bCheck;
  if (bCheck.exists) {
    const realBlobs = realpathIfExists(blobsDir);
    if (!realBlobs || !sameDir(realBlobs, path.join(realStore, 'blobs'))) {
      return { ok: false, code: 'EACCES', error: `Backup blobs directory resolved outside store: ${blobsDir}` };
    }
  }

  const snCheck = checkOrCreateDir(snapshotsDir, 'backup snapshots directory');
  if (!snCheck.ok) return snCheck;
  if (snCheck.exists) {
    const realSnaps = realpathIfExists(snapshotsDir);
    if (!realSnaps || !sameDir(realSnaps, path.join(realStore, 'snapshots'))) {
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

export function hasExplicitBackupStoreOverride(opts = {}) {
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
export function ensureDefaultBackupStoreMigrated(storeDir, opts = {}) {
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
  const remainingMs = deadline - performance.now();
  if (remainingMs <= 0) {
    if (sharingDenied && reclaim.missing) return acquireError;
    return {
      ok: false,
      code: 'ELOCKED',
      error: `Backup store is locked by another hm process (${lockPath}); try again shortly.`,
    };
  }
  return { ok: true, acquired: false, waitMs: Math.min(backoffMs, Math.ceil(remainingMs)) };
}

/**
 * Interprocess exclusive store lock via atomic `O_CREAT | O_EXCL | O_WRONLY` lockfile.
 * Never steals a live PID's lock regardless of age, serializes stale reclamation via `.lock.reclaim`,
 * and verifies own token before unlinking.
 */
/** Store locks held by this process's async callers, by store identity (#644). */
const asyncLockHolds = new Map();

/** One key per store however its path is spelled (case, links): `dev:ino`, else the normalized path. */
function storeHoldKey(storeDir) {
  try {
    const st = fs.statSync(storeDir, { bigint: true });
    if (st.ino !== 0n) return `${st.dev}:${st.ino}`;
  } catch {
    // Missing or unreadable store falls back to its normalized physical path key.
  }
  return exactFsKey(resolveClosestPhysicalPath(storeDir));
}

function lockTimings(opts, heldHere = false) {
  const timeout = Number(opts.lockTimeoutMs);
  const stale = Number(opts.staleLockMs);
  return {
    // A sync wait blocks the event loop, so an async holder in this process could never release.
    lockTimeoutMs: heldHere ? 0 : Number.isFinite(timeout) && timeout >= 0 ? timeout : DEFAULT_LOCK_TIMEOUT_MS,
    staleLockMs: Number.isFinite(stale) && stale > 0 ? stale : DEFAULT_STALE_LOCK_MS,
  };
}

/**
 * Acquire the exclusive backup store lock and run `fn(dirs)` with stale-lock recovery.
 *
 * @feature backup-store
 * @boundary Validates backup store directories without following symlinks and coordinates exclusive interprocess `.store.lock` files.
 */
export function withBackupStoreLock(storeDir, fn, opts = {}) {
  // Strictly read-only callers never migrate a legacy store and never create `.store.lock`.
  if (opts.lockless === true) {
    const readDirs = validateBackupStoreDirs(storeDir, { create: false });
    return readDirs.ok ? fn(readDirs) : readDirs;
  }
  const migGuard = ensureDefaultBackupStoreMigrated(storeDir, opts);
  if (!migGuard.ok) return migGuard;
  const create = Boolean(opts.create);
  const dirs = validateBackupStoreDirs(storeDir, { create });
  if (!dirs.ok) return dirs;
  if (!dirs.exists) {
    return fn(dirs);
  }

  const lockPath = path.join(dirs.storeDir, '.store.lock');
  const { lockTimeoutMs, staleLockMs } = lockTimings(opts, asyncLockHolds.get(storeHoldKey(dirs.storeDir)) > 0);

  const deadline = performance.now() + lockTimeoutMs;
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

export async function withBackupStoreLockAsync(storeDir, fn, opts = {}) {
  const signal = opts.signal || null;
  if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup operation cancelled' };
  // Read-only callers (`hm_backup_diff`, sync diff): a concurrent prune surfaces as a per-file diff error.
  if (opts.lockless === true) {
    const readDirs = validateBackupStoreDirs(storeDir, { create: false });
    return readDirs.ok ? await fn(readDirs) : readDirs;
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
  const { lockTimeoutMs, staleLockMs } = lockTimings(opts);

  const deadline = performance.now() + lockTimeoutMs;
  const token = createLockToken();
  let backoffMs = 15;
  while (true) {
    if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup operation cancelled' };
    const attempt = tryAcquireBackupStoreLock(lockPath, token, staleLockMs, deadline, backoffMs);
    if (!attempt.ok) return attempt;
    if (attempt.acquired) break;
    await sleepAsyncMs(attempt.waitMs, signal);
    backoffMs = Math.min(60, Math.round(backoffMs * 1.4));
  }

  const holdKey = storeHoldKey(dirs.storeDir);
  asyncLockHolds.set(holdKey, (asyncLockHolds.get(holdKey) || 0) + 1);
  try {
    return await fn(dirs);
  } finally {
    releaseFileLock(lockPath, token);
    if (asyncLockHolds.get(holdKey) > 1) asyncLockHolds.set(holdKey, asyncLockHolds.get(holdKey) - 1);
    else asyncLockHolds.delete(holdKey);
  }
}
