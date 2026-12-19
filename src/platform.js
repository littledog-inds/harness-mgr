import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { isPidAlive, readCacheWipeMarker, withCacheWipeLock } from './fs-safe.js';

import { resolveAuthoritativeWindowsSystemRoot } from './win-system-root.js';
import { APP_DIR_NAME, LEGACY_APP_DIR_NAME, getCacheDir, getConfigDir, getDefaultCacheDir, getLegacyCacheDir, getLegacyConfigDir, readPlatformEnvVar, resolveEnvHomeDir, resolveExplicitEnvHomeDir, tracePathResolutionSteps } from './platform-dirs.js';

export { APP_DIR_NAME, LEGACY_APP_DIR_NAME, getCacheDir, getConfigDir, getDefaultCacheDir, getLegacyCacheDir, getLegacyConfigDir, readPlatformEnvVar, resolveEnvHomeDir, resolveExplicitEnvHomeDir, resolveAuthoritativeWindowsSystemRoot, tracePathResolutionSteps };
export const IS_WIN = process.platform === 'win32';
const IS_LINUX = process.platform === 'linux';
export const IS_MAC = process.platform === 'darwin';

function detectWslEnv() {
  if (!IS_LINUX) return false;
  if (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) return true;
  try {
    if (fs.existsSync('/proc/sys/fs/binfmt_misc/WSLInterop')) return true;
    const rel = fs.readFileSync('/proc/version', 'utf8');
    return /microsoft|wsl/i.test(rel);
  } catch {
    return false;
  }
}

export const IS_WSL = detectWslEnv();
export const WSL_DISTRO = IS_WSL ? (process.env.WSL_DISTRO_NAME || 'WSL') : null;

const OWNED_CONFIG_FILES = Object.freeze(['config.json']);
const OWNED_CONFIG_DIRS = Object.freeze(['themes', 'backups']);
const OWNED_CACHE_FILES = Object.freeze([
  'version-cache.json',
  'self-update-cache.json',
  'wsl-cache.json',
  'registry-cache.json',
]);
const OWNED_CACHE_DIRS = Object.freeze(['registry-cache']);

const migratedLegacyPairs = new Set();
let legacyMigrationSuspended = false;

/** Suspend legacy directory migration for this process: `--dry-run` previews and usage errors stay read-only. */
export function setLegacyMigrationSuspended(suspended) {
  legacyMigrationSuspended = Boolean(suspended);
}

function realpathSafeNative(fsOps, p) {
  try {
    if (typeof fsOps.realpathSync?.native === 'function') {
      return fsOps.realpathSync.native(p);
    }
    if (typeof fsOps.realpathSync === 'function') {
      return fsOps.realpathSync(p);
    }
  } catch { /* path missing or unreadable */ }
  return null;
}

function verifyNonSymlinkChildRealpath(fsOps, parentReal, childPath, childName) {
  if (!parentReal) return true;
  const childReal = realpathSafeNative(fsOps, childPath);
  if (!childReal) return false;
  return normalizeFsPath(childReal) === normalizeFsPath(path.join(parentReal, childName));
}

/**
 * @feature config-writes
 * @boundary Creates a 0700 migration target directory.
 */
function ensureSafeTargetDir(fsOps, targetDir) {
  try {
    fsOps.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  } catch (err) {
    if (err?.code !== 'EEXIST') {
      return { ok: false, error: err?.message || String(err), code: err?.code || null };
    }
  }

  try {
    const post = fsOps.lstatSync(targetDir);
    if (post.isSymbolicLink?.() || !post.isDirectory?.()) {
      return { ok: false, error: `Refused symlink or non-directory target: ${targetDir}`, code: 'ENOTDIR' };
    }
    const parentReal = realpathSafeNative(fsOps, path.dirname(targetDir));
    if (!verifyNonSymlinkChildRealpath(fsOps, parentReal, targetDir, path.basename(targetDir))) {
      return { ok: false, error: `Refused reparse-point target directory: ${targetDir}`, code: 'ELOOP' };
    }
    return { ok: true, realDir: realpathSafeNative(fsOps, targetDir) };
  } catch (err) {
    return { ok: false, error: err?.message || String(err), code: err?.code || null };
  }
}

const MIGRATE_FILE_MAX_BYTES = Object.freeze({
  'version-cache.json': 256 * 1024,
  'config.json': 2 * 1024 * 1024,
  'self-update-cache.json': 2 * 1024 * 1024,
  'wsl-cache.json': 2 * 1024 * 1024,
  'registry-cache.json': 2 * 1024 * 1024,
});
const DEFAULT_MIGRATE_FILE_MAX_BYTES = 2 * 1024 * 1024;
const BACKUP_MIGRATE_MANIFEST_MAX_BYTES = 4 * 1024 * 1024;
const BACKUP_MIGRATE_STALE_LOCK_MS = 30_000;

function resolveClosestPhysicalPathLocal(fsOps, absPath) {
  const resolved = path.resolve(absPath);
  const direct = realpathSafeNative(fsOps, resolved);
  if (direct) return direct;
  const suffix = [];
  let cur = resolved;
  for (let i = 0; i < 64; i++) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    suffix.unshift(path.basename(cur));
    cur = parent;
    const realAnc = realpathSafeNative(fsOps, cur);
    if (realAnc) return path.join(realAnc, ...suffix);
  }
  return resolved;
}

function readBackupLockSingleFdLocal(fsOps, lockPath) {
  const constants = fsOps.constants || fs.constants;
  const openFlags =
    (constants?.O_RDONLY ?? 0) |
    (typeof constants?.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0) |
    (typeof constants?.O_NONBLOCK === 'number' ? constants.O_NONBLOCK : 0);
  let fd = null;
  try {
    fd = fsOps.openSync(lockPath, openFlags);
    const st = fsOps.fstatSync(fd);
    if (!st.isFile?.()) return { status: 'invalid', st: null, raw: null };
    if (IS_WIN) {
      const parentReal = realpathSafeNative(fsOps, path.dirname(lockPath));
      if (!verifyNonSymlinkChildRealpath(fsOps, parentReal, lockPath, path.basename(lockPath))) {
        return { status: 'invalid', st: null, raw: null };
      }
    }
    const maxLen = Math.min(Math.max(Number(st.size) || 0, 0), 8192);
    const buf = Buffer.allocUnsafe(maxLen);
    let offset = 0;
    while (offset < maxLen) {
      const n = fsOps.readSync(fd, buf, offset, maxLen - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return { status: 'ok', st, raw: buf.subarray(0, offset).toString('utf8') };
  } catch (err) {
    if (err?.code === 'ENOENT') return { status: 'missing', st: null, raw: null };
    if (err?.code === 'ELOOP') return { status: 'invalid', st: null, raw: null };
    return { status: 'error', st: null, raw: null };
  } finally {
    if (fd !== null) {
      try { fsOps.closeSync(fd); } catch { /* best-effort fd close */ }
    }
  }
}

function releaseOwnedBackupLockLocal(fsOps, lockPath, token) {
  try {
    const read = readBackupLockSingleFdLocal(fsOps, lockPath);
    if (read.status === 'ok') {
      const parsed = JSON.parse(read.raw);
      if (parsed && parsed.pid === process.pid && parsed.token === token) {
        fsOps.unlinkSync(lockPath);
      }
    }
  } catch { /* best-effort lock release; stale recovery reclaims leftovers */ }
}

/**
 * @feature config-writes
 * @boundary Writes a reclaim marker and deletes a stale backup migration lock.
 */
function tryReclaimStaleBackupLockLocal(fsOps, backupsDir, lockPath, staleLockMs) {
  const initial = readBackupLockSingleFdLocal(fsOps, lockPath);
  if (initial.status === 'missing') return { ok: true, reclaimed: true };
  if (initial.status !== 'ok' || !initial.st) return { ok: false, reclaimed: false };
  const lst = initial.st;
  const ageMs = Date.now() - lst.mtimeMs;
  if (ageMs < staleLockMs) return { ok: true, reclaimed: false };

  let parsed = null;
  try {
    parsed = JSON.parse(initial.raw);
  } catch { /* corrupt lock payload falls through as unowned */ }
  const hasValidPid = parsed && Number.isInteger(parsed.pid) && parsed.pid > 0;
  const deadOwner = hasValidPid && !isPidAlive(parsed.pid);
  const corruptOld = !hasValidPid && ageMs >= staleLockMs * 2;
  if (!deadOwner && !corruptOld) return { ok: true, reclaimed: false };

  const constants = fsOps.constants || fs.constants;
  const createExclFlags =
    (constants?.O_CREAT ?? 0) |
    (constants?.O_EXCL ?? 0) |
    (constants?.O_WRONLY ?? 1) |
    (typeof constants?.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0);
  const reclaimPath = path.join(backupsDir, '.lock.reclaim');
  const reclaimToken = `${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  let reclaimAcquired = false;
  for (let rAttempt = 0; rAttempt < 2 && !reclaimAcquired; rAttempt++) {
    let reclaimFd = null;
    try {
      reclaimFd = fsOps.openSync(reclaimPath, createExclFlags, 0o600);
      fsOps.writeSync(
        reclaimFd,
        JSON.stringify({ pid: process.pid, token: reclaimToken, createdAt: Date.now() }) + '\n'
      );
      fsOps.closeSync(reclaimFd);
      reclaimFd = null;
      reclaimAcquired = true;
    } catch (reclaimErr) {
      if (reclaimFd !== null) {
        try { fsOps.closeSync(reclaimFd); } catch { /* best-effort fd close */ }
      }
      if (reclaimErr?.code === 'EEXIST' && rAttempt === 0) {
        // Recover an abandoned .lock.reclaim left behind by a crashed process so migration never wedges permanently.
        try {
          const rRead = readBackupLockSingleFdLocal(fsOps, reclaimPath);
          if (rRead.status === 'ok' && rRead.st && Date.now() - rRead.st.mtimeMs >= staleLockMs) {
            let rParsed = null;
            try { rParsed = JSON.parse(rRead.raw); } catch { /* corrupt reclaim payload treated as unowned */ }
            const rValid = rParsed && Number.isInteger(rParsed.pid) && rParsed.pid > 0;
            const rDead = rValid && !isPidAlive(rParsed.pid);
            const rCorruptOld = !rValid && Date.now() - rRead.st.mtimeMs >= staleLockMs * 2;
            if (rDead || rCorruptOld) {
              fsOps.unlinkSync(reclaimPath);
              continue;
            }
          }
        } catch { /* another process raced on reclaimPath; treat as not reclaimed */ }
      }
      return { ok: true, reclaimed: false };
    }
  }
  if (!reclaimAcquired) return { ok: true, reclaimed: false };

  try {
    const current = readBackupLockSingleFdLocal(fsOps, lockPath);
    if (current.status === 'missing') return { ok: true, reclaimed: true };
    if (current.status !== 'ok' || !current.st) return { ok: false, reclaimed: false };
    const sameIdentity =
      initial.raw !== null &&
      current.raw === initial.raw &&
      current.st.mtimeMs === lst.mtimeMs &&
      current.st.size === lst.size &&
      (IS_WIN || current.st.ino === lst.ino);
    if (!sameIdentity) return { ok: true, reclaimed: false };
    fsOps.unlinkSync(lockPath);
    return { ok: true, reclaimed: true };
  } catch (err) {
    if (err?.code === 'ENOENT') return { ok: true, reclaimed: true };
    return { ok: true, reclaimed: false };
  } finally {
    releaseOwnedBackupLockLocal(fsOps, reclaimPath, reclaimToken);
  }
}

/**
 * @feature config-writes
 * @boundary Creates the exclusive backup migration lockfile.
 */
function acquireExclusiveBackupMigrationLock(fsOps, backupsDir, staleLockMs = BACKUP_MIGRATE_STALE_LOCK_MS) {
  const constants = fsOps.constants || fs.constants;
  const createExclFlags =
    (constants?.O_CREAT ?? 0) |
    (constants?.O_EXCL ?? 0) |
    (constants?.O_WRONLY ?? 1) |
    (typeof constants?.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0);
  const lockPath = path.join(backupsDir, '.store.lock');
  const token = `${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;

  for (let attempt = 0; attempt < 2; attempt++) {
    let fd = null;
    try {
      fd = fsOps.openSync(lockPath, createExclFlags, 0o600);
      fsOps.writeSync(fd, JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }) + '\n');
      fsOps.closeSync(fd);
      fd = null;
      return { ok: true, lockPath, token };
    } catch (err) {
      if (fd !== null) {
        try { fsOps.closeSync(fd); } catch { /* best-effort fd close */ }
      }
      if (err?.code !== 'EEXIST') {
        return { ok: false, reason: 'backup-store-locked' };
      }
      if (attempt === 0) {
        const reclaim = tryReclaimStaleBackupLockLocal(fsOps, backupsDir, lockPath, staleLockMs);
        if (reclaim.ok && reclaim.reclaimed) continue;
      }
      return { ok: false, reason: 'backup-store-locked' };
    }
  }
  return { ok: false, reason: 'backup-store-locked' };
}

function isSameOrInsidePath(candidatePath, rootPath) {
  const normCand = normalizeFsPath(candidatePath);
  const normRoot = normalizeFsPath(rootPath);
  if (!normCand || !normRoot) return false;
  if (normCand === normRoot) return true;
  const sep = normRoot.endsWith(path.sep) ? '' : path.sep;
  return normCand.startsWith(normRoot + sep);
}

/**
 * @feature config-writes
 * @boundary Copies one file into place without following symlinks.
 */
function copyFileSingleFdNoFollow(
  fsOps,
  srcPath,
  dstPath,
  realSrcParent,
  entryName,
  ensureTargetFn = null,
  maxBytes = DEFAULT_MIGRATE_FILE_MAX_BYTES
) {
  const constants = fsOps.constants || fs.constants;
  const noFollow = typeof constants?.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
  const nonBlock = typeof constants?.O_NONBLOCK === 'number' ? constants.O_NONBLOCK : 0;
  const readFlags = (constants?.O_RDONLY ?? 0) | noFollow | nonBlock;
  const writeFlags =
    (constants?.O_WRONLY ?? 1) |
    (constants?.O_CREAT ?? 0) |
    (constants?.O_EXCL ?? 0) |
    noFollow;

  let srcFd = null;
  let dstFd = null;
  let tmpPath = null;
  let tmpCreated = false;
  try {
    srcFd = fsOps.openSync(srcPath, readFlags);
    const srcStat = fsOps.fstatSync(srcFd);
    if (!srcStat.isFile?.()) {
      return { status: 'skipped', reason: 'not-file' };
    }
    if (typeof srcStat.size === 'number' && srcStat.size > maxBytes) {
      return { status: 'skipped', reason: 'oversized' };
    }
    if (!noFollow) {
      // On Windows O_NOFOLLOW is 0; reject symlinks/reparse points by comparing canonical target to legacy parent.
      if (!verifyNonSymlinkChildRealpath(fsOps, realSrcParent, srcPath, entryName)) {
        return { status: 'skipped', reason: 'symlink-or-reparse-point' };
      }
    }

    // Preserve owner read/write bits capped at 0o600 (retaining 0o400 read-only files on POSIX).
    const targetMode =
      !IS_WIN && typeof srcStat.mode === 'number' ? (srcStat.mode & 0o600) || 0o600 : 0o600;

    if (typeof ensureTargetFn === 'function') {
      const ensured = ensureTargetFn();
      if (!ensured.ok) {
        return { status: 'target-error', error: ensured.error, code: ensured.code || null };
      }
    }

    // Fast-path check before creating a temp sibling if destination already exists.
    try {
      fsOps.lstatSync(dstPath);
      return { status: 'skipped', reason: 'exists' };
    } catch (dstErr) {
      if (dstErr?.code !== 'ENOENT') {
        return { status: 'error', error: dstErr?.message || String(dstErr), code: dstErr?.code || null };
      }
    }

    const dstDir = path.dirname(dstPath);
    const rand = crypto.randomBytes(6).toString('hex');
    tmpPath = path.join(dstDir, `.hm-migrate-${process.pid}-${rand}.tmp`);

    try {
      dstFd = fsOps.openSync(tmpPath, writeFlags, 0o600);
      tmpCreated = true;
    } catch (openDstErr) {
      return { status: 'error', error: openDstErr?.message || String(openDstErr), code: openDstErr?.code || null };
    }

    const chunk = Buffer.allocUnsafe(65536);
    let readPos = 0;
    while (true) {
      const remaining = maxBytes - readPos + 1;
      const toRead = Math.min(chunk.length, remaining);
      const n = fsOps.readSync(srcFd, chunk, 0, toRead, readPos);
      if (n <= 0) break;
      if (readPos + n > maxBytes) {
        return { status: 'skipped', reason: 'oversized' };
      }
      let written = 0;
      while (written < n) {
        const w = fsOps.writeSync(dstFd, chunk, written, n - written);
        if (w <= 0) {
          throw new Error(`Short write migrating ${entryName}`);
        }
        written += w;
      }
      readPos += n;
    }

    if (!IS_WIN) {
      if (typeof fsOps.fchmodSync === 'function') {
        try {
          fsOps.fchmodSync(dstFd, targetMode);
        } catch { /* best-effort mode preservation; file was already created with targetMode */ }
      }
    }

    fsOps.closeSync(dstFd);
    dstFd = null;
    fsOps.closeSync(srcFd);
    srcFd = null;

    if (!IS_WIN && typeof fsOps.fchmodSync !== 'function' && typeof fsOps.chmodSync === 'function') {
      try {
        fsOps.chmodSync(tmpPath, targetMode);
      } catch { /* best-effort mode preservation on fallback fsOps */ }
    }

    // Publish atomically without overwriting an existing destination.
    // linkSync fails atomically with EEXIST on POSIX and NTFS when dstPath already exists.
    // Never fall back to renameSync (which could clobber a concurrent writer): defer cleanly instead.
    if (typeof fsOps.linkSync !== 'function') {
      return { status: 'deferred', reason: 'no-link-support' };
    }
    try {
      fsOps.linkSync(tmpPath, dstPath);
    } catch (linkErr) {
      if (linkErr?.code === 'EEXIST') {
        return { status: 'skipped', reason: 'exists' };
      }
      if (
        linkErr?.code === 'EPERM' ||
        linkErr?.code === 'ENOTSUP' ||
        linkErr?.code === 'EXDEV' ||
        linkErr?.code === 'ENOSYS'
      ) {
        return { status: 'deferred', reason: 'no-link-support' };
      }
      return { status: 'error', error: linkErr?.message || String(linkErr), code: linkErr?.code || null };
    }

    return { status: 'copied' };
  } catch (err) {
    if (err?.code === 'ENOENT') return { status: 'missing' };
    if (err?.code === 'ELOOP' || err?.code === 'EISDIR') return { status: 'skipped', reason: 'symlink-or-dir' };
    return { status: 'error', error: err?.message || String(err), code: err?.code || null };
  } finally {
    if (dstFd !== null) {
      try { fsOps.closeSync(dstFd); } catch { /* best-effort fd close */ }
    }
    if (srcFd !== null) {
      try { fsOps.closeSync(srcFd); } catch { /* best-effort fd close */ }
    }
    if (tmpCreated && tmpPath) {
      try { fsOps.unlinkSync(tmpPath); } catch { /* best-effort temp file cleanup */ }
    }
  }
}

/**
 * @feature config-writes
 * @boundary Recursively copies a directory without following symlinks.
 */
function copyDirNoFollowSafe(
  fsOps,
  srcDir,
  dstDir,
  realSrcDir,
  depth = 0,
  { skipLockFiles = false, fileMaxBytes = DEFAULT_MIGRATE_FILE_MAX_BYTES } = {}
) {
  if (depth > 16) {
    return { ok: true, hadSkipped: true };
  }
  try {
    fsOps.mkdirSync(dstDir, { recursive: false, mode: 0o700 });
  } catch (err) {
    return { ok: false, hadSkipped: false, error: err?.message || String(err), code: err?.code || null };
  }

  let entries;
  try {
    entries = fsOps.readdirSync(srcDir);
  } catch (err) {
    return { ok: false, hadSkipped: false, error: err?.message || String(err), code: err?.code || null };
  }

  let hadSkipped = false;
  for (const name of entries) {
    if (skipLockFiles && depth === 0 && (name === '.store.lock' || name === '.lock.reclaim')) {
      continue;
    }
    const childSrc = path.join(srcDir, name);
    const childDst = path.join(dstDir, name);
    let st;
    try {
      st = fsOps.lstatSync(childSrc);
    } catch {
      hadSkipped = true;
      continue;
    }
    if (st.isSymbolicLink?.()) {
      hadSkipped = true;
      continue;
    }
    if (st.isDirectory?.()) {
      if (!verifyNonSymlinkChildRealpath(fsOps, realSrcDir, childSrc, name)) {
        hadSkipped = true;
        continue;
      }
      const childReal = realpathSafeNative(fsOps, childSrc);
      const sub = copyDirNoFollowSafe(fsOps, childSrc, childDst, childReal, depth + 1, {
        skipLockFiles,
        fileMaxBytes,
      });
      if (!sub.ok) return sub;
      if (sub.hadSkipped) hadSkipped = true;
    } else if (st.isFile?.()) {
      const copied = copyFileSingleFdNoFollow(fsOps, childSrc, childDst, realSrcDir, name, null, fileMaxBytes);
      if (copied.status === 'error') {
        return { ok: false, hadSkipped, error: copied.error, code: copied.code };
      }
      if (copied.status !== 'copied') {
        hadSkipped = true;
      }
    } else {
      hadSkipped = true;
    }
  }
  return { ok: true, hadSkipped };
}

function pathOverlapsTarget(fsOps, rawDir, targetDir) {
  if (!rawDir) return false;
  const resolvedDir = path.resolve(rawDir);
  const resolvedTarget = path.resolve(targetDir);
  if (isSameOrInsidePath(resolvedDir, resolvedTarget) || isSameOrInsidePath(resolvedTarget, resolvedDir)) {
    return true;
  }
  const physDir = resolveClosestPhysicalPathLocal(fsOps, resolvedDir);
  const physTarget = resolveClosestPhysicalPathLocal(fsOps, resolvedTarget);
  return isSameOrInsidePath(physDir, physTarget) || isSameOrInsidePath(physTarget, physDir);
}

function findOverlappingMigrationOverride(fsOps, srcPath, dstPath, env, isDirMove = false) {
  const hits = (ov) => pathOverlapsTarget(fsOps, ov, srcPath) || pathOverlapsTarget(fsOps, ov, dstPath);
  const backupOverrides = [readPlatformEnvVar(env, 'HM_BACKUP_DIR', IS_WIN), readPlatformEnvVar(process.env, 'HM_BACKUP_DIR', IS_WIN)].filter(Boolean);
  if (backupOverrides.some(hits)) return 'hm-backup-dir-override';
  const dirOverrides = ['HM_CONFIG_DIR', 'HM_CACHE_DIR'].flatMap((k) => [readPlatformEnvVar(env, k, IS_WIN), readPlatformEnvVar(process.env, k, IS_WIN)]).filter(Boolean);
  if (dirOverrides.some(hits)) return 'hm-dir-override';
  if (!isDirMove) return null;
  const moveTargets = [srcPath, dstPath, resolveClosestPhysicalPathLocal(fsOps, srcPath), resolveClosestPhysicalPathLocal(fsOps, dstPath)];
  const insideMovedDir = (step) => moveTargets.some((t) => isSameOrInsidePath(step, t));
  for (const cfgDir of [readPlatformEnvVar(process.env, 'HM_CONFIG_DIR', IS_WIN) || getConfigDir(), readPlatformEnvVar(env, 'HM_CONFIG_DIR', IS_WIN) || getConfigDir({ env })]) {
    const cfgFile = path.join(path.resolve(cfgDir), 'config.json');
    const { traversedPaths } = tracePathResolutionSteps(fsOps, cfgFile);
    if (traversedPaths.some(insideMovedDir)) return 'hm-dir-override';
    const real = realpathSafeNative(fsOps, cfgFile);
    if (real && insideMovedDir(real)) return 'hm-dir-override';
  }
  return null;
}

/**
 * @feature config-writes
 * @boundary Moves a legacy hm directory to its new location and removes the emptied source.
 */
function migrateLegacyDirPair(
  legacyDir,
  targetDir,
  { files, dirs, fsOps, force = false, respectEnv = true, scope = 'full', env = process.env }
) {
  const result = {
    migrated: false,
    alreadyChecked: false,
    moved: [],
    skipped: [],
    errors: [],
    removedLegacyDir: false,
  };

  const resolvedLegacy = path.resolve(legacyDir);
  const resolvedTarget = path.resolve(targetDir);
  if (normalizeFsPath(resolvedLegacy) === normalizeFsPath(resolvedTarget)) {
    return result;
  }

  const pairKey = `${scope}:${normalizeFsPath(resolvedLegacy)}=>${normalizeFsPath(resolvedTarget)}`;
  if (!force && migratedLegacyPairs.has(pairKey)) {
    result.alreadyChecked = true;
    return result;
  }

  let legacyStat;
  try {
    legacyStat = fsOps.lstatSync(resolvedLegacy);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      migratedLegacyPairs.add(pairKey);
      return result;
    }
    result.errors.push({ path: resolvedLegacy, error: err?.message || String(err), code: err?.code || null });
    migratedLegacyPairs.add(pairKey);
    return result;
  }

  if (legacyStat.isSymbolicLink?.() || !legacyStat.isDirectory?.()) {
    result.skipped.push({ path: resolvedLegacy, reason: 'symlink-or-non-dir' });
    migratedLegacyPairs.add(pairKey);
    return result;
  }

  const legacyParentReal = realpathSafeNative(fsOps, path.dirname(resolvedLegacy));
  if (!verifyNonSymlinkChildRealpath(fsOps, legacyParentReal, resolvedLegacy, path.basename(resolvedLegacy))) {
    result.skipped.push({ path: resolvedLegacy, reason: 'reparse-point' });
    migratedLegacyPairs.add(pairKey);
    return result;
  }
  const realLegacyDir = realpathSafeNative(fsOps, resolvedLegacy);

  // Pre-check target directory if it already exists: refuse symlinks or non-directories before touching anything.
  try {
    const existingTarget = fsOps.lstatSync(resolvedTarget);
    if (existingTarget.isSymbolicLink?.() || !existingTarget.isDirectory?.()) {
      result.skipped.push({ path: resolvedTarget, reason: 'unsafe-target' });
      migratedLegacyPairs.add(pairKey);
      return result;
    }
    const targetParentReal = realpathSafeNative(fsOps, path.dirname(resolvedTarget));
    if (!verifyNonSymlinkChildRealpath(fsOps, targetParentReal, resolvedTarget, path.basename(resolvedTarget))) {
      result.skipped.push({ path: resolvedTarget, reason: 'reparse-point-target' });
      migratedLegacyPairs.add(pairKey);
      return result;
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      result.errors.push({ path: resolvedTarget, error: err?.message || String(err), code: err?.code || null });
      migratedLegacyPairs.add(pairKey);
      return result;
    }
  }

  let targetEnsured = false;
  let hasDeferred = false;
  const ensureTargetOnce = () => {
    if (targetEnsured) return { ok: true };
    const ens = ensureSafeTargetDir(fsOps, resolvedTarget);
    if (ens.ok) targetEnsured = true;
    return ens;
  };

  // 1. Copy owned files individually via atomic temp-sibling staging + non-clobbering publish.
  // Legacy files are intentionally retained (non-destructive) so concurrent pre-upgrade processes
  // or rollbacks never lose saves; `hm config purge` cleans both canonical and legacy dirs.
  for (const fileName of files) {
    const srcPath = path.join(resolvedLegacy, fileName);
    const dstPath = path.join(resolvedTarget, fileName);
    const fileOverrideReason = respectEnv ? findOverlappingMigrationOverride(fsOps, srcPath, dstPath, env) : null;
    if (fileOverrideReason) {
      result.skipped.push({ path: srcPath, reason: fileOverrideReason });
      hasDeferred = true;
      continue;
    }

    const maxBytes = MIGRATE_FILE_MAX_BYTES[fileName] || DEFAULT_MIGRATE_FILE_MAX_BYTES;
    const copyRes = copyFileSingleFdNoFollow(fsOps, srcPath, dstPath, realLegacyDir, fileName, ensureTargetOnce, maxBytes);
    if (copyRes.status === 'missing') {
      continue;
    }
    if (copyRes.status === 'target-error') {
      result.errors.push({ path: resolvedTarget, error: copyRes.error, code: copyRes.code || null });
      break;
    }
    if (copyRes.status === 'copied') {
      result.moved.push({ from: srcPath, to: dstPath });
      result.migrated = true;
    } else if (copyRes.status === 'skipped' || copyRes.status === 'deferred') {
      result.skipped.push({ path: srcPath, reason: copyRes.reason });
    } else if (copyRes.status === 'error') {
      result.errors.push({ path: dstPath, error: copyRes.error, code: copyRes.code || null });
    }
  }

  // 2. Migrate owned subdirectories individually (never touching app/ or unknown user files)
  for (const dirName of dirs) {
    const srcPath = path.join(resolvedLegacy, dirName);
    const dstPath = path.join(resolvedTarget, dirName);

    let srcLst;
    try {
      srcLst = fsOps.lstatSync(srcPath);
    } catch (err) {
      if (err?.code === 'ENOENT') continue;
      result.errors.push({ path: srcPath, error: err?.message || String(err), code: err?.code || null });
      continue;
    }
    if (srcLst.isSymbolicLink?.() || !srcLst.isDirectory?.()) {
      result.skipped.push({ path: srcPath, reason: 'symlink-or-non-dir' });
      continue;
    }
    if (!verifyNonSymlinkChildRealpath(fsOps, realLegacyDir, srcPath, dirName)) {
      result.skipped.push({ path: srcPath, reason: 'reparse-point' });
      continue;
    }

    const dirOverrideReason = respectEnv ? findOverlappingMigrationOverride(fsOps, srcPath, dstPath, env, true) : null;
    if (dirOverrideReason) {
      result.skipped.push({ path: srcPath, reason: dirOverrideReason });
      hasDeferred = true;
      continue;
    }

    let backupLock = null;
    if (dirName === 'backups') {
      // Atomically acquire exclusive .store.lock before moving backups/ (reclaiming stale dead-PID locks only).
      backupLock = acquireExclusiveBackupMigrationLock(fsOps, srcPath);
      if (!backupLock.ok) {
        result.skipped.push({ path: srcPath, reason: 'backup-store-locked' });
        hasDeferred = true;
        continue;
      }
    }

    let activeLockPath = backupLock ? backupLock.lockPath : null;
    try {
      let dstExists = false;
      try {
        fsOps.lstatSync(dstPath);
        dstExists = true;
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          result.errors.push({ path: dstPath, error: err?.message || String(err), code: err?.code || null });
          continue;
        }
      }
      if (dstExists) {
        result.skipped.push({ path: dstPath, reason: 'exists' });
        continue;
      }

      const ensured = ensureTargetOnce();
      if (!ensured.ok) {
        result.errors.push({ path: resolvedTarget, error: ensured.error, code: ensured.code || null });
        break;
      }

      try {
        fsOps.renameSync(srcPath, dstPath);
        if (backupLock) {
          activeLockPath = path.join(dstPath, '.store.lock');
        }
        result.moved.push({ from: srcPath, to: dstPath });
        result.migrated = true;
      } catch (renameErr) {
        if (renameErr?.code === 'EEXIST' || renameErr?.code === 'ENOTEMPTY') {
          result.skipped.push({ path: dstPath, reason: 'exists' });
        } else if (renameErr?.code === 'EXDEV') {
          // Stage cross-device copy in a private temp sibling so partial copies never pollute dstPath.
          // Retain srcPath untouched after publish so concurrent saves/creations in srcPath are never lost.
          const stageDir = path.join(
            resolvedTarget,
            `.hm-migrate-dir-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`
          );
          let stagePublished = false;
          try {
            const realSrcSub = realpathSafeNative(fsOps, srcPath);
            const copied = copyDirNoFollowSafe(fsOps, srcPath, stageDir, realSrcSub, 0, {
              skipLockFiles: dirName === 'backups',
              fileMaxBytes: dirName === 'backups' ? BACKUP_MIGRATE_MANIFEST_MAX_BYTES : DEFAULT_MIGRATE_FILE_MAX_BYTES,
            });
            if (!copied.ok) {
              result.errors.push({ path: dstPath, error: copied.error, code: copied.code || null });
            } else if (dirName === 'backups' && copied.hadSkipped) {
              // Never publish a partial/incomplete backup store on EXDEV; clean up stageDir and defer cleanly.
              result.skipped.push({ path: srcPath, reason: 'backup-copy-incomplete' });
              hasDeferred = true;
            } else {
              let dstAppeared = false;
              try {
                fsOps.lstatSync(dstPath);
                dstAppeared = true;
              } catch (checkErr) {
                if (checkErr?.code !== 'ENOENT') dstAppeared = true;
              }
              if (dstAppeared) {
                result.skipped.push({ path: dstPath, reason: 'exists' });
              } else {
                try {
                  fsOps.renameSync(stageDir, dstPath);
                  stagePublished = true;
                  result.moved.push({ from: srcPath, to: dstPath });
                  result.migrated = true;
                } catch (pubErr) {
                  if (pubErr?.code === 'EEXIST' || pubErr?.code === 'ENOTEMPTY') {
                    result.skipped.push({ path: dstPath, reason: 'exists' });
                  } else {
                    result.errors.push({ path: dstPath, error: pubErr?.message || String(pubErr), code: pubErr?.code || null });
                  }
                }
              }
            }
          } finally {
            if (!stagePublished) {
              try {
                fsOps.rmSync(stageDir, { recursive: true, force: true });
              } catch { /* best-effort staging dir cleanup */ }
            }
          }
        } else {
          result.errors.push({ path: dstPath, error: renameErr?.message || String(renameErr), code: renameErr?.code || null });
        }
      }
    } finally {
      if (backupLock && activeLockPath) {
        releaseOwnedBackupLockLocal(fsOps, activeLockPath, backupLock.token);
      }
    }
  }

  // 3. Remove legacy directory ONLY if it is completely empty and not protected by an active override (non-recursive rmdirSync)
  if (respectEnv && findOverlappingMigrationOverride(fsOps, resolvedLegacy, resolvedLegacy, env)) {
    hasDeferred = true;
  } else {
    try {
      const remaining = fsOps.readdirSync(resolvedLegacy);
      if (Array.isArray(remaining) && remaining.length === 0) {
        fsOps.rmdirSync(resolvedLegacy);
        result.removedLegacyDir = true;
      }
    } catch {
      // Non-empty or permission denied — leave legacy directory safely in place.
    }
  }

  if (hasDeferred) migratedLegacyPairs.delete(pairKey);
  else migratedLegacyPairs.add(pairKey);
  return result;
}

/**
 * Safely migrate hm-owned config and cache entries from legacy `harness-manager` directories
 * to `harness-mgr` directories.
 * - Migrates only known hm-owned files/subdirs individually (never moves `app/` or unknown files).
 * - Rejects symlinks/reparse points for parent, target, and entries.
 * - Never overwrites entries that already exist in `harness-mgr`.
 * - Removes the legacy directory via `rmdirSync` only when completely empty afterward.
 * - Idempotent per `${legacyDir}=>${targetDir}` pair; never throws.
 */
export function migrateLegacyAppDirs(opts = {}) {
  const summary = {
    migrated: false,
    alreadyChecked: false,
    moved: [],
    skipped: [],
    errors: [],
    removedLegacyDirs: [],
  };
  if (legacyMigrationSuspended) return summary;

  try {
    const fsOps = opts.fs || fs;
    const force = Boolean(opts.force);
    const respectEnv = opts.respectEnv !== false;
    const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
    const dirOpts = opts.env && typeof opts.env === 'object' ? { env } : undefined;
    const hasExplicitConfigDir = Boolean(respectEnv && readPlatformEnvVar(env, 'HM_CONFIG_DIR', IS_WIN));

    const legacyCfg = getLegacyConfigDir(dirOpts);
    const targetCfg = getConfigDir(dirOpts);
    const legacyCache = getLegacyCacheDir(dirOpts);
    const targetCache = getDefaultCacheDir(dirOpts);
    const hasExplicitCacheDir = Boolean(respectEnv && readPlatformEnvVar(env, 'HM_CACHE_DIR', IS_WIN));

    const pairMap = new Map();
    const addPair = (legacyDir, targetDir, files, dirs, scopeTag) => {
      const key = `${normalizeFsPath(legacyDir)}=>${normalizeFsPath(targetDir)}`;
      if (!pairMap.has(key)) {
        pairMap.set(key, { legacyDir, targetDir, files: new Set(), dirs: new Set(), scopes: new Set() });
      }
      const entry = pairMap.get(key);
      for (const f of files) entry.files.add(f);
      for (const d of dirs) entry.dirs.add(d);
      entry.scopes.add(scopeTag);
    };

    if (!hasExplicitConfigDir) {
      addPair(legacyCfg, targetCfg, OWNED_CONFIG_FILES, OWNED_CONFIG_DIRS, 'config');
    }
    // Cache-only entries migrate separately under the target cache wipe lock (when the legacy
    // cache directory actually exists) so a concurrent or prior local-data wipe/purge is atomic
    // and never undone by legacy migration.
    const sameConfigAndCache =
      !hasExplicitConfigDir &&
      normalizeFsPath(legacyCfg) === normalizeFsPath(legacyCache) &&
      normalizeFsPath(targetCfg) === normalizeFsPath(targetCache);

    // An explicit HM_CACHE_DIR means no cache migration, so there may be nothing to do.
    if (pairMap.size === 0 && hasExplicitCacheDir) return summary;

    let allAlreadyChecked = true;
    const recordPairResult = (legacyDir, res) => {
      if (!res) return;
      if (!res.alreadyChecked) allAlreadyChecked = false;
      if (res.migrated) summary.migrated = true;
      summary.moved.push(...res.moved);
      summary.skipped.push(...res.skipped);
      summary.errors.push(...res.errors);
      if (res.removedLegacyDir) summary.removedLegacyDirs.push(legacyDir);
    };

    for (const plan of pairMap.values()) {
      const scope = [...plan.scopes].sort().join('+');
      const res = migrateLegacyDirPair(plan.legacyDir, plan.targetDir, {
        files: [...plan.files],
        dirs: [...plan.dirs],
        fsOps,
        force,
        respectEnv,
        scope,
        env,
      });
      recordPairResult(plan.legacyDir, res);
    }

    let legacyCacheExists = false;
    try {
      const lst = fsOps.lstatSync(legacyCache);
      legacyCacheExists = Boolean(lst && !lst.isSymbolicLink() && lst.isDirectory());
    } catch { /* legacy cache dir absent or unreadable */ }

    if (legacyCacheExists && !hasExplicitCacheDir) {
      const runCacheMigration = () => {
        if (fsOps === fs && readCacheWipeMarker(targetCache)) {
          return null;
        }
        return migrateLegacyDirPair(legacyCache, targetCache, {
          files: [...OWNED_CACHE_FILES],
          dirs: [...OWNED_CACHE_DIRS],
          fsOps,
          force,
          respectEnv,
          scope: sameConfigAndCache ? 'cache+config' : 'cache',
          env,
        });
      };
      const cacheRes =
        fsOps === fs
          ? withCacheWipeLock(targetCache, runCacheMigration, { busyValue: null, onError: () => null })
          : runCacheMigration();
      recordPairResult(legacyCache, cacheRes);
    }

    summary.alreadyChecked = allAlreadyChecked;
  } catch (err) {
    summary.errors.push({ path: 'migrateLegacyAppDirs', error: err?.message || String(err), code: err?.code || null });
  }

  return summary;
}

export function getPlatformLabel() {
  if (IS_WIN) return 'Windows';
  if (IS_WSL) return `WSL (${WSL_DISTRO})`;
  if (IS_LINUX) return 'Linux';
  if (IS_MAC) return 'macOS';
  return process.platform;
}

/**
 * Normalize a filesystem directory path for deduplication (case-insensitive on Windows, case-sensitive on Linux).
 */
export function normalizeFsPath(p) {
  if (!p) return '';
  const cleaned = String(p).replace(/^"|"$/g, '').trim();
  if (!cleaned) return '';
  let resolved;
  try {
    resolved = path.resolve(cleaned);
  } catch {
    resolved = cleaned;
  }
  const trimmed = resolved.length > 1 ? resolved.replace(/[\\/]+$/, '') : resolved;
  return IS_WIN ? trimmed.toLowerCase() : trimmed;
}

const WIN_SYSTEM_ROOT_RE = /^C:[\\/]Windows$/i;
export function resolveWindowsClipExe(opts = {}) {
  const fsOps = opts.fs || fs;
  const env = opts.env || process.env;
  const rawSystemRoot = String(env.SystemRoot || env.SYSTEMROOT || '').trim();
  const rawWinDir = String(env.windir || env.WINDIR || '').trim();
  const hasFile = (p) => {
    try {
      return fsOps.statSync(p).isFile();
    } catch {
      return false;
    }
  };

  // Prefer authoritative NT kernel \SystemRoot (works on non-C: installs like D:\Windows and
  // ignores spoofed SYSTEMROOT/WINDIR env vars). Never fall back to C: when kernel root resolved.
  const authRoot = resolveAuthoritativeWindowsSystemRoot(opts);
  if (authRoot) {
    const candidate = `${authRoot}\\System32\\clip.exe`;
    return hasFile(candidate) ? candidate : null;
  }

  // Fallback only when kernel \SystemRoot is unavailable (e.g. virtual test fs):
  // require every supplied env root to match C:\Windows (decline conflicting or non-C: overrides).
  if (rawSystemRoot || rawWinDir) {
    const matched = [rawSystemRoot, rawWinDir]
      .filter(Boolean)
      .every((rawRoot) => WIN_SYSTEM_ROOT_RE.test(rawRoot.replace(/[\\/]+$/, '')));
    if (!matched) return null;
  }

  const candidate = 'C:\\Windows\\System32\\clip.exe';
  return hasFile(candidate) ? candidate : null;
}

export function resolveWindowsExplorerExe(opts = {}) {
  const fsOps = opts.fs || fs;
  const env = opts.env || process.env;
  const rawSystemRoot = String(env.SystemRoot || env.SYSTEMROOT || '').trim();
  const rawWinDir = String(env.windir || env.WINDIR || '').trim();
  const hasFile = (p) => {
    try {
      return fsOps.statSync(p).isFile();
    } catch {
      return false;
    }
  };
  const authRoot = resolveAuthoritativeWindowsSystemRoot(opts);
  if (authRoot) {
    const candidate = `${authRoot}\\explorer.exe`;
    return hasFile(candidate) ? candidate : null;
  }
  // Fail closed when kernel \SystemRoot is unavailable and any supplied env root disagrees with C:\Windows.
  if (rawSystemRoot || rawWinDir) {
    const matched = [rawSystemRoot, rawWinDir]
      .filter(Boolean)
      .every((rawRoot) => WIN_SYSTEM_ROOT_RE.test(rawRoot.replace(/[\\/]+$/, '')));
    if (!matched) return null;
  }
  const fallback = 'C:\\Windows\\explorer.exe';
  return hasFile(fallback) ? fallback : null;
}

const TRUSTED_POSIX_CLIPBOARD_DIRS = [
  '/usr/bin',
  '/bin',
  '/usr/local/bin',
  '/opt/homebrew/bin',
  '/run/current-system/sw/bin',
];

function resolveTrustedPosixClipboardBin(binName, opts = {}) {
  const fsOps = opts.fs || fs;
  const env = opts.env || process.env;
  for (const dir of TRUSTED_POSIX_CLIPBOARD_DIRS) {
    const candidate = `${dir}/${binName}`;
    try {
      if (!fsOps.statSync(candidate).isFile()) continue;
      if (typeof fsOps.accessSync === 'function') {
        fsOps.accessSync(candidate, fs.constants.X_OK);
      }
      return candidate;
    } catch { /* candidate absent or not executable; try next */ }
  }
  // Support known Nix profile bin directories (never scanning arbitrary PATH dirs)
  // and verify the canonical target resolves to the expected binary inside read-only /nix/store.
  if (typeof fsOps.realpathSync === 'function') {
    const home = typeof env.HOME === 'string' && env.HOME.startsWith('/') ? env.HOME.replace(/\/+$/, '') : '';
    const xdgState =
      typeof env.XDG_STATE_HOME === 'string' && env.XDG_STATE_HOME.startsWith('/')
        ? env.XDG_STATE_HOME.replace(/\/+$/, '')
        : home
          ? `${home}/.local/state`
          : '';
    const user = typeof env.USER === 'string' && /^[A-Za-z0-9._-]+$/.test(env.USER) ? env.USER : '';
    const nixProfileDirs = [
      '/nix/var/nix/profiles/default/bin',
      home ? `${home}/.nix-profile/bin` : null,
      xdgState ? `${xdgState}/nix/profile/bin` : null,
      user ? `/etc/profiles/per-user/${user}/bin` : null,
    ].filter(Boolean);
    for (const dir of nixProfileDirs) {
      const candidate = `${dir}/${binName}`;
      try {
        const realTarget = fsOps.realpathSync(candidate);
        if (!realTarget.startsWith('/nix/store/') || !realTarget.endsWith(`/bin/${binName}`)) continue;
        if (!fsOps.statSync(realTarget).isFile()) continue;
        if (typeof fsOps.accessSync === 'function') {
          fsOps.accessSync(realTarget, fs.constants.X_OK);
        }
        return realTarget;
      } catch { /* candidate absent or not executable; try next */ }
    }
  }
  return null;
}

function unescapeProcMountField(raw) {
  return raw
    .replace(/\\040/g, ' ')
    .replace(/\\011/g, '\t')
    .replace(/\\012/g, '\n')
    .replace(/\\134/g, '\\');
}

const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;

function extractWslDriveLetter(source, fsType, rawOptions) {
  const directMatch = source.match(/^([A-Za-z]):\\?$/);
  if (directMatch) {
    return directMatch[1].toUpperCase();
  }
  if (fsType === '9p' && rawOptions) {
    const options = unescapeProcMountField(rawOptions);
    if (/(?:^|,)aname=drvfs(?:;|,|$)/i.test(options)) {
      const pathMatch = options.match(/(?:^|;|,)path=([A-Za-z]):[\\/]?(?:;|,|$)/i);
      if (pathMatch) {
        return pathMatch[1].toUpperCase();
      }
    }
  }
  return null;
}

function statDirIdentity(fsOps, targetPath) {
  const readStat = (fn) => {
    try {
      return fn(targetPath, { bigint: true });
    } catch {
      try {
        return fn(targetPath);
      } catch {
        return null;
      }
    }
  };
  const st =
    typeof fsOps.lstatSync === 'function'
      ? readStat(fsOps.lstatSync.bind(fsOps))
      : typeof fsOps.statSync === 'function'
        ? readStat(fsOps.statSync.bind(fsOps))
        : null;
  if (!st || st.isSymbolicLink?.() || !st.isDirectory?.()) return null;
  const rawIno = st.ino;
  const ino =
    typeof rawIno === 'bigint'
      ? rawIno > 0n
        ? rawIno.toString()
        : null
      : typeof rawIno === 'number' && Number.isFinite(rawIno) && rawIno > 0
        ? String(Math.trunc(rawIno))
        : null;
  if (!ino) return null;
  const rawMtime = st.mtimeMs;
  const mtimeSec =
    typeof rawMtime === 'bigint'
      ? Number(rawMtime / 1000n)
      : typeof rawMtime === 'number' && Number.isFinite(rawMtime)
        ? Math.trunc(rawMtime / 1000)
        : null;
  return { ino, mtimeSec };
}

const WSL_STATFS_FREE_TOLERANCE_BLOCKS = 1024n;

function readStatFsVolume(fsOps, targetPath) {
  if (typeof fsOps.statfsSync !== 'function') return null;
  let st = null;
  try {
    st = fsOps.statfsSync(targetPath, { bigint: true });
  } catch {
    try {
      st = fsOps.statfsSync(targetPath);
    } catch {
      return null;
    }
  }
  if (!st) return null;
  const toBig = (v) => {
    if (typeof v === 'bigint') return v >= 0n ? v : null;
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return BigInt(Math.trunc(v));
    return null;
  };
  const bsize = toBig(st.bsize);
  const blocks = toBig(st.blocks);
  const bfree = toBig(st.bfree);
  if (bsize === null || blocks === null || bfree === null || bsize === 0n || blocks === 0n) {
    return null;
  }
  return { bsize, blocks, bfree };
}

function statFsMatchesHostVolume(hostVol, candVol) {
  if (!hostVol || !candVol) return false;
  if (hostVol.bsize !== candVol.bsize || hostVol.blocks !== candVol.blocks) return false;
  const diff = hostVol.bfree >= candVol.bfree ? hostVol.bfree - candVol.bfree : candVol.bfree - hostVol.bfree;
  return diff <= WSL_STATFS_FREE_TOLERANCE_BLOCKS;
}

export function resolveWslClipExe(opts = {}) {
  const fsOps = opts.fs || fs;
  const isRegularNonSymlinkFile = (p) => {
    try {
      if (typeof fsOps.lstatSync === 'function') {
        const lst = fsOps.lstatSync(p);
        if (lst.isSymbolicLink?.() || !lst.isFile()) return false;
        return true;
      }
      return fsOps.statSync(p).isFile();
    } catch {
      return false;
    }
  };

  // Inspect only authoritative drvfs/9p drive-root mounts from /proc/mounts (never trust PATH/WINDIR/SYSTEMROOT).
  // Also locate the read-only WSL2 host drivers mount (aname=drivers), which mirrors the running host's
  // <SystemRoot>\System32\DriverStore\FileRepository with matching NTFS inode identity and live volume geometry.
  const matches = [];
  const seenDrives = new Set();
  let hostDriversMount = null;
  try {
    const mountsText = fsOps.readFileSync('/proc/mounts', 'utf8');
    for (const line of String(mountsText || '').split('\n')) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 3) continue;
      const source = unescapeProcMountField(parts[0]);
      const mountPoint = unescapeProcMountField(parts[1]).replace(/\/+$/, '');
      const fsType = parts[2].toLowerCase();
      const rawOptions = parts[3] || '';
      if (!mountPoint || !mountPoint.startsWith('/') || CTRL_CHAR_RE.test(mountPoint)) continue;
      if (mountPoint.split('/').some((seg) => seg === '..')) continue;

      if (
        !hostDriversMount &&
        fsType === '9p' &&
        source === 'drivers' &&
        rawOptions &&
        /(?:^|,)ro(?:,|$)/i.test(rawOptions) &&
        /(?:^|,)aname=drivers(?:;|,|$)/i.test(unescapeProcMountField(rawOptions))
      ) {
        hostDriversMount = mountPoint;
        continue;
      }

      if (fsType !== 'drvfs' && fsType !== '9p') continue;
      if (rawOptions && /(?:^|,)noexec(?:,|$)/i.test(rawOptions)) continue;

      const drive = extractWslDriveLetter(source, fsType, rawOptions);
      if (!drive || seenDrives.has(drive)) continue;

      const kernelPath = `${mountPoint}/Windows/System32/ntoskrnl.exe`;
      const clipPath = `${mountPoint}/Windows/System32/clip.exe`;
      if (isRegularNonSymlinkFile(kernelPath) && isRegularNonSymlinkFile(clipPath)) {
        seenDrives.add(drive);
        matches.push({ drive, mountPoint, clipPath });
      }
    }
  } catch {
    return null;
  }

  if (matches.length === 0) return null;

  // Primary WSL2 verification: match the running host's read-only 9p DriverStore mount identity
  // (NTFS FileId inode + mtime + live statfs volume size & free blocks) against
  // <mount>/Windows/System32/DriverStore/FileRepository.
  // Authoritatively verifies non-C: host volumes (e.g. D:\Windows) and rejects removable or cloned disks.
  if (hostDriversMount) {
    const hostId = statDirIdentity(fsOps, hostDriversMount);
    const hostVol = readStatFsVolume(fsOps, hostDriversMount);
    if (!hostId || !hostVol) return null;
    const verified = matches.filter((m) => {
      const repoDir = `${m.mountPoint}/Windows/System32/DriverStore/FileRepository`;
      const candId = statDirIdentity(fsOps, repoDir);
      if (!candId || candId.ino !== hostId.ino) return false;
      if (hostId.mtimeSec !== null && candId.mtimeSec !== null && candId.mtimeSec !== hostId.mtimeSec) {
        return false;
      }
      const candVol = readStatFsVolume(fsOps, m.mountPoint);
      return statFsMatchesHostVolume(hostVol, candVol);
    });
    return verified.length === 1 ? verified[0].clipPath : null;
  }

  // Fallback when WSL2 host drivers mount is absent (e.g. WSL1): only trust C:\, never unverified non-C: disks.
  const cMatch = matches.find((m) => m.drive === 'C');
  return cMatch ? cMatch.clipPath : null;
}

function getClipboardCandidates(opts = {}) {
  if (Array.isArray(opts.candidates)) return opts.candidates;
  if (IS_WIN) {
    const clipExe = resolveWindowsClipExe(opts);
    return clipExe ? [[clipExe, []]] : [];
  }
  const fsOps = opts.fs || fs;
  if (IS_MAC) {
    const pbcopy = resolveTrustedPosixClipboardBin('pbcopy', { fs: fsOps });
    return pbcopy ? [[pbcopy, []]] : [];
  }
  const out = [];
  if (IS_WSL) {
    const wslClip = resolveWslClipExe(opts);
    if (wslClip) out.push([wslClip, []]);
  }
  for (const [bin, args] of [
    ['wl-copy', []],
    ['xclip', ['-selection', 'clipboard']],
    ['xsel', ['--clipboard', '--input']],
  ]) {
    const resolved = resolveTrustedPosixClipboardBin(bin, { fs: fsOps });
    if (resolved) out.push([resolved, args]);
  }
  return out;
}

/**
 * Copy text to the system clipboard across Windows, WSL, Linux (Wayland/X11), and macOS.
 * Waits synchronously for exit status/errors (with a short timeout) so missing or failing
 * Linux/WSL clipboard backends fall through cleanly to the next candidate.
 * @feature subprocess
 * @boundary Pipes text to a platform clipboard command with shell: false.
 */
export function copyToClipboard(text, opts = {}) {
  if (!text) return false;
  const candidates = getClipboardCandidates(opts);
  const timeout = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 2000;
  const runSync = typeof opts.spawnSync === 'function' ? opts.spawnSync : spawnSync;
  const payload = String(text);

  for (const [cmd, args] of candidates) {
    try {
      const res = runSync(cmd, args, {
        input: payload,
        encoding: 'utf8',
        timeout,
        shell: false,
        windowsHide: true,
        // Ignore stdout/stderr so clipboard-holder forks (wl-copy, xclip) do not keep pipes open
        stdio: ['pipe', 'ignore', 'ignore'],
      });
      if (!res?.error && res?.status === 0) {
        return true;
      }
    } catch { /* clipboard helper failed; try next candidate */ }
  }
  return false;
}

function tryCopyCandidateAsync(spawnFn, cmd, args, payload, timeoutMs, abortSignal = null) {
  return new Promise((resolve) => {
    if (abortSignal?.aborted) {
      resolve(false);
      return;
    }

    let child;
    try {
      child = spawnFn(cmd, args, {
        shell: false,
        windowsHide: true,
        // Ignore stdout/stderr so clipboard-holder forks (wl-copy, xclip) do not keep pipes open
        stdio: ['pipe', 'ignore', 'ignore'],
      });
    } catch {
      resolve(false);
      return;
    }

    if (!child) {
      resolve(false);
      return;
    }

    let settled = false;
    let cancelled = false;
    let timer = null;

    const killChild = () => {
      try {
        child.stdin?.destroy?.();
      } catch { /* best-effort stdin teardown */ }
      try {
        child.kill?.('SIGKILL');
      } catch {
        try {
          child.kill?.();
        } catch { /* child already exited */ }
      }
    };

    const onAbort = () => {
      cancelled = true;
      killChild();
      finish(false);
    };

    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (abortSignal) {
        try {
          abortSignal.removeEventListener?.('abort', onAbort);
        } catch { /* best-effort listener cleanup */ }
      }
      resolve(Boolean(ok));
    };

    if (abortSignal) {
      if (abortSignal.aborted) {
        onAbort();
        return;
      }
      abortSignal.addEventListener?.('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => {
      cancelled = true;
      killChild();
      finish(false);
    }, timeoutMs);

    child.on?.('error', () => finish(false));
    child.on?.('close', (code, closeSignal) => finish(!cancelled && !abortSignal?.aborted && code === 0 && !closeSignal));

    if (child.stdin) {
      child.stdin.on?.('error', () => {});
      try {
        child.stdin.end?.(payload);
      } catch { /* child closed stdin early; exit handler reports failure */ }
    }
  });
}

/**
 * Asynchronously copy text to the system clipboard without blocking the event loop.
 * Enforces a per-candidate timeout and optional AbortSignal, kills stalled clipboard children
 * cleanly, ignores stdin EPIPE errors, and falls through to the next candidate on failure or timeout.
 * @feature subprocess
 * @boundary Asynchronously pipes text to a platform clipboard command with a per-candidate timeout.
 */
export async function copyToClipboardAsync(text, opts = {}) {
  const signal = opts.signal || null;
  if (!text || signal?.aborted) return false;
  const candidates = getClipboardCandidates(opts);
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 2000;
  const spawnFn = typeof opts.spawn === 'function' ? opts.spawn : spawn;
  const payload = String(text);

  for (const [cmd, args] of candidates) {
    if (signal?.aborted) return false;
    const ok = await tryCopyCandidateAsync(spawnFn, cmd, args, payload, timeoutMs, signal);
    if (ok) return true;
    if (signal?.aborted) return false;
  }
  return false;
}

/**
 * Build the platform-specific command and arguments for `openExternalTarget`.
 * Supports `opts.platform`, `opts.isWsl`, and `opts.fs` for deterministic cross-platform testing.
 */
export function buildOpenExternalInvocation(target, selectFile = false, opts = {}) {
  if (!target || typeof target !== 'string') return null;
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const isWin = platform === 'win32';
  const isMac = platform === 'darwin';
  const isWsl = typeof opts.isWsl === 'boolean' ? opts.isWsl : platform === 'linux' && IS_WSL;
  const fsOps = opts.fs || fs;
  const pathMod = isWin ? path.win32 : path.posix;
  const isUrl = /^https?:\/\//i.test(target);

  const statTarget = () => {
    try {
      return fsOps.statSync(target);
    } catch {
      return null;
    }
  };

  if (isWin) {
    const explorerExe = resolveWindowsExplorerExe(opts);
    if (!explorerExe) return null;
    let args;
    if (isUrl) {
      args = [target];
    } else {
      const st = statTarget();
      if (selectFile && st?.isFile()) {
        args = ['/select,', target];
      } else {
        const dir = st?.isDirectory() ? target : pathMod.dirname(target);
        args = [dir];
      }
    }
    return {
      cmd: explorerExe,
      args,
      spawnOptions: { detached: true, stdio: 'ignore', shell: false, windowsHide: false },
    };
  }

  if (isMac) {
    let args;
    if (isUrl) {
      args = [target];
    } else {
      const st = statTarget();
      if (selectFile && st?.isFile()) {
        args = ['-R', target];
      } else if (st?.isDirectory()) {
        args = [target];
      } else {
        args = [pathMod.dirname(target)];
      }
    }
    return {
      cmd: 'open',
      args,
      spawnOptions: { detached: true, stdio: 'ignore', shell: false },
    };
  }

  const st = isUrl ? null : statTarget();
  const openTarget = isUrl ? target : st?.isDirectory() ? target : pathMod.dirname(target);
  const cmd = isWsl && isUrl ? 'wslview' : 'xdg-open';
  return {
    cmd,
    args: [openTarget],
    spawnOptions: { detached: true, stdio: 'ignore', shell: false },
  };
}

/**
 * Open a URL, file, or folder in the platform's file manager / browser.
 * @feature subprocess
 * @boundary Spawns the platform file manager or browser to open a URL, file, or folder.
 */
export function openExternalTarget(target, selectFile = false, opts = {}) {
  if (!target) return false;
  try {
    const spec = buildOpenExternalInvocation(target, selectFile, opts);
    if (!spec) return false;
    const spawnFn = typeof opts.spawn === 'function' ? opts.spawn : spawn;
    const child = spawnFn(spec.cmd, spec.args, spec.spawnOptions);
    child?.on?.('error', () => {});
    child?.unref?.();
    return true;
  } catch {
    return false;
  }
}

const HOMEBREW_KNOWN_CELLAR_RE =
  /^(?:\/opt\/homebrew|\/usr\/local|\/home\/linuxbrew\/\.linuxbrew)\/Cellar\/[^/]+\/[^/]+(?:\/|$)/i;
const HOMEBREW_CUSTOM_CELLAR_LIBEXEC_RE =
  /\/Cellar\/[A-Za-z0-9][A-Za-z0-9@._+-]*\/(?:\d[A-Za-z0-9._+-]*|HEAD(?:-[A-Za-z0-9._+-]+)?)\/libexec\//;

/**
 * Return true when `rawPath` is inside a POSIX Homebrew/Linuxbrew Cellar keg directory
 * (anchored `/opt/homebrew/Cellar/...`, `/usr/local/Cellar/...`, `/home/linuxbrew/.linuxbrew/Cellar/...`,
 * or a custom Homebrew prefix matching `Cellar/<formula>/<version>/libexec/`).
 * Returns false on native Windows, and never matches real npm global packages under
 * `<brew-prefix>/lib/node_modules` or unrelated directories such as `/srv/Cellar/node/22/lib/node_modules`.
 */
export function isHomebrewCellarPath(rawPath, isWin = IS_WIN) {
  if (isWin || !rawPath || typeof rawPath !== 'string') return false;
  const slash = rawPath.replace(/\\/g, '/');
  return HOMEBREW_KNOWN_CELLAR_RE.test(slash) || HOMEBREW_CUSTOM_CELLAR_LIBEXEC_RE.test(slash);
}

/**
 * Effective Codex home: a non-empty `env.CODEX_HOME` (leading `~/` expands against `homeDir`),
 * otherwise `<homeDir>/.codex`. Callers pass an empty `env` when an explicit home isolates the scan.
 *
 * @param {string | null | undefined} homeDir
 * @param {Record<string, string | undefined> | null} [env]
 * @returns {string}
 */
export function getCodexHome(homeDir, env = process.env) {
  const raw = typeof env?.CODEX_HOME === 'string' ? env.CODEX_HOME.trim() : '';
  if (raw) {
    return path.resolve(homeDir && /^~[\\/]/.test(raw) ? path.join(homeDir, raw.slice(2)) : raw);
  }
  return path.join(homeDir || os.homedir(), '.codex');
}
