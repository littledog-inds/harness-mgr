// Shared atomic file writes and filesystem safety helpers (Issue #268)

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { IS_WIN } from './platform.js';

const RETRYABLE_WIN_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const IGNORABLE_FSYNC_CODES = new Set(['EINVAL', 'EROFS', 'EPERM', 'ENOTSUP', 'ENOSYS', 'EBADF']);
const WIN_RETRY_DELAYS_MS = [10, 25, 50];

/**
 * Synchronous bounded delay used only for transient Windows rename contention (`EPERM`/`EBUSY`).
 *
 * @param {number} ms
 */
function sleepSyncMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  try {
    const sab = new SharedArrayBuffer(4);
    const view = new Int32Array(sab);
    Atomics.wait(view, 0, 0, Math.trunc(ms));
  } catch {
    // Fallback if SharedArrayBuffer is unavailable in a restricted runtime
    const end = Date.now() + Math.trunc(ms);
    while (Date.now() < end) {
      // bounded short wait
    }
  }
}

/**
 * Sanitize a temp file prefix so it cannot escape the destination directory.
 *
 * @param {string | undefined} rawPrefix
 * @returns {string}
 */
function sanitizeTmpPrefix(rawPrefix) {
  if (typeof rawPrefix !== 'string' || !rawPrefix.trim()) return '.hm-tmp';
  const cleaned = rawPrefix.trim().replace(/[^A-Za-z0-9._-]/g, '_');
  if (!cleaned || cleaned === '.' || cleaned === '..') return '.hm-tmp';
  return cleaned.startsWith('.') ? cleaned : `.${cleaned}`;
}

/**
 * Atomically write a file using an exclusive sibling temp file (`O_CREAT | O_EXCL | O_WRONLY`),
 * explicit POSIX permissions (default `0600`), best-effort `fsync`, atomic `rename`,
 * bounded Windows `EPERM`/`EBUSY` rename retries, and guaranteed temp-file cleanup on failure.
 *
 * @param {string} destPath
 * @param {string | Buffer | Uint8Array} data
 * @param {{
 *   mode?: number,
 *   encoding?: string,
 *   mkdir?: boolean,
 *   fsync?: boolean,
 *   tmpPrefix?: string,
 *   retries?: number,
 *   fsOps?: typeof fs,
 *   platform?: string,
 * }} [opts]
 * @feature config-writes
 * @boundary Atomically writes files via exclusive sibling temp files (O_CREAT|O_EXCL), explicit POSIX mode 0600, fsync, and bounded Windows rename retries.
 */
export function writeFileAtomic(destPath, data, opts = {}) {
  const fsOps = opts.fsOps || fs;
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const isWin = platform === 'win32';
  const safeMode = (Number(opts.mode ?? 0o600) & 0o777) || 0o600;
  const encoding = typeof opts.encoding === 'string' ? opts.encoding : 'utf8';
  const shouldMkdir = opts.mkdir !== false;
  const shouldFsync = opts.fsync !== false;
  const maxRetries =
    Number.isFinite(opts.retries) && opts.retries >= 0
      ? Math.min(Math.trunc(opts.retries), WIN_RETRY_DELAYS_MS.length)
      : WIN_RETRY_DELAYS_MS.length;

  const dir = path.dirname(destPath);
  const prefix = sanitizeTmpPrefix(opts.tmpPrefix);
  const token = crypto.randomBytes(6).toString('hex');
  const tmpPath = path.join(dir, `${prefix}.${process.pid}.${Date.now()}.${token}.tmp`);
  const buf = Buffer.isBuffer(data)
    ? data
    : data instanceof Uint8Array
      ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
      : Buffer.from(String(data), encoding);

  const writeFlags =
    (fsOps.constants?.O_CREAT ?? fs.constants.O_CREAT) |
    (fsOps.constants?.O_EXCL ?? fs.constants.O_EXCL) |
    (fsOps.constants?.O_WRONLY ?? fs.constants.O_WRONLY);

  let fd = null;
  let createdTmp = false;
  let renamed = false;

  try {
    if (shouldMkdir) {
      fsOps.mkdirSync(dir, { recursive: true });
    }

    fd = fsOps.openSync(tmpPath, writeFlags, safeMode);
    createdTmp = true;

    let offset = 0;
    while (offset < buf.length) {
      const written = fsOps.writeSync(fd, buf, offset, buf.length - offset);
      if (written <= 0) {
        throw new Error(`Short write while persisting ${path.basename(destPath)}`);
      }
      offset += written;
    }

    if (!isWin) {
      if (typeof fsOps.fchmodSync === 'function') {
        fsOps.fchmodSync(fd, safeMode);
      } else if (typeof fsOps.chmodSync === 'function') {
        fsOps.chmodSync(tmpPath, safeMode);
      }
    }

    if (shouldFsync && typeof fsOps.fsyncSync === 'function') {
      try {
        fsOps.fsyncSync(fd);
      } catch (fsyncErr) {
        if (!IGNORABLE_FSYNC_CODES.has(fsyncErr?.code || '')) {
          throw fsyncErr;
        }
      }
    }

    fsOps.closeSync(fd);
    fd = null;

    let attempt = 0;
    while (true) {
      try {
        fsOps.renameSync(tmpPath, destPath);
        renamed = true;
        break;
      } catch (renameErr) {
        if (isWin && RETRYABLE_WIN_RENAME_CODES.has(renameErr?.code || '') && attempt < maxRetries) {
          sleepSyncMs(WIN_RETRY_DELAYS_MS[attempt] ?? 25);
          attempt++;
          continue;
        }
        throw renameErr;
      }
    }
  } finally {
    if (fd !== null) {
      try {
        fsOps.closeSync(fd);
      } catch {}
    }
    if (createdTmp && !renamed) {
      try {
        fsOps.unlinkSync(tmpPath);
      } catch {}
    }
  }
}

/**
 * Safely call `fs.lstatSync`, returning `null` on error.
 *
 * @param {string} target
 * @param {typeof fs} [fsOps]
 */
export function lstatSafe(target, fsOps = fs) {
  try {
    return fsOps.lstatSync(target);
  } catch {
    return null;
  }
}

/**
 * Safely call `fs.statSync`, returning `null` on error.
 *
 * @param {string} target
 * @param {typeof fs} [fsOps]
 */
export function statSafe(target, fsOps = fs) {
  try {
    return fsOps.statSync(target);
  } catch {
    return null;
  }
}

/**
 * Safely resolve canonical realpath (preferring `realpathSync.native`), returning `null` on error.
 *
 * @param {string} target
 * @param {typeof fs} [fsOps]
 * @returns {string | null}
 */
export function realpathSafe(target, fsOps = fs) {
  try {
    return typeof fsOps.realpathSync?.native === 'function'
      ? fsOps.realpathSync.native(target)
      : fsOps.realpathSync(target);
  } catch {
    return null;
  }
}

/**
 * Returns `true` when `targetPath` is equal to or strictly inside `dirPath`.
 * Case-insensitive on Windows (`win32`), case-sensitive on POSIX, and traversal-safe.
 *
 * @param {string} targetPath
 * @param {string} dirPath
 * @param {string} [platform]
 * @returns {boolean}
 */
export function isPathInsideDir(targetPath, dirPath, platform = process.platform) {
  if (typeof targetPath !== 'string' || typeof dirPath !== 'string' || !targetPath || !dirPath) {
    return false;
  }
  const isWin = platform === 'win32';
  const pathMod = isWin ? path.win32 : path.posix;
  const resolvedTarget = pathMod.resolve(targetPath);
  const resolvedDir = pathMod.resolve(dirPath);
  const normTarget = isWin ? resolvedTarget.toLowerCase() : resolvedTarget;
  const normDir = isWin ? resolvedDir.toLowerCase() : resolvedDir;
  const rel = pathMod.relative(normDir, normTarget);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${pathMod.sep}`) && !pathMod.isAbsolute(rel));
}

/**
 * Parse Windows `PATHEXT` into a normalized lowercase deduplicated extension list
 * with standard `.exe`/`.cmd`/`.bat`/`.ps1` fallbacks.
 *
 * @param {string | null | undefined} [pathExtEnv]
 * @returns {string[]}
 */
export function getWinPathExts(pathExtEnv) {
  const raw = pathExtEnv ?? process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD;.PS1';
  const exts = [];
  const seen = new Set();
  for (const part of String(raw).split(';')) {
    const trimmed = part.trim().toLowerCase();
    if (!trimmed) continue;
    const ext = trimmed.startsWith('.') ? trimmed : `.${trimmed}`;
    if (!seen.has(ext)) {
      seen.add(ext);
      exts.push(ext);
    }
  }
  for (const fallback of ['.exe', '.cmd', '.bat', '.ps1']) {
    if (!seen.has(fallback)) {
      seen.add(fallback);
      exts.push(fallback);
    }
  }
  return exts;
}

/**
 * Returns `true` when `candidate` is an existing regular file that is executable
 * on the target platform (checking `X_OK` or mode bits on POSIX).
 *
 * @param {string} candidate
 * @param {{ fsOps?: typeof fs, isWin?: boolean, checkAccess?: boolean }} [opts]
 * @returns {boolean}
 */
export function isExecutableFile(candidate, opts = {}) {
  const fsOps = opts.fsOps || fs;
  const isWin = typeof opts.isWin === 'boolean' ? opts.isWin : IS_WIN;
  const checkAccess = opts.checkAccess !== false;
  try {
    const st = fsOps.statSync(candidate);
    if (!st.isFile()) return false;
    if (!isWin) {
      if (checkAccess && typeof fsOps.accessSync === 'function') {
        fsOps.accessSync(candidate, fs.constants.X_OK);
      } else if ((st.mode & 0o111) === 0) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}
