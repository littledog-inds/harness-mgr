// Shared atomic file writes and filesystem safety helpers (Issue #268)

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// This module imports only Node built-ins, so `platform.js` can use its primitives without a cycle.
const IS_WIN = process.platform === 'win32';
const RETRYABLE_WIN_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const IGNORABLE_FSYNC_CODES = new Set(['EINVAL', 'EROFS', 'EPERM', 'ENOTSUP', 'ENOSYS', 'EBADF']);
const WIN_RETRY_DELAYS_MS = [10, 25, 50];

/**
 * Block the thread for `ms` milliseconds. Non-positive and non-finite values return at once.
 *
 * @param {number} ms
 */
export function sleepSyncMs(ms) {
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

/**
 * Whether a process with this PID exists. `EPERM` means it exists but belongs to another user.
 *
 * @param {unknown} pid
 * @returns {boolean}
 */
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || /** @type {number} */ (pid) <= 0) return false;
  try {
    process.kill(/** @type {number} */ (pid), 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * Read at most `maxBytes` of a regular file through one descriptor, without following a symlink
 * and without blocking on a FIFO. `invalid` means the entry is not a plain file; `error` means
 * the read was inconclusive (for example a Windows sharing violation).
 *
 * @param {string} filePath
 * @param {{ maxBytes?: number }} [opts]
 * @returns {{ status: 'ok', st: { mtimeMs: number, size: number, ino: number, isFile: () => boolean }, raw: string, truncated: boolean } | { status: 'missing' | 'invalid' | 'error', st: null, raw: null }}
 */
export function readRegularFileNoFollowSafe(filePath, { maxBytes = 8192 } = {}) {
  const fail = (/** @type {'missing' | 'invalid' | 'error'} */ status) => ({ status, st: null, raw: null });
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  let fd = null;
  try {
    fd = fs.openSync(filePath, flags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return fail('invalid');
    if (!fs.constants.O_NOFOLLOW) {
      // Windows has no O_NOFOLLOW. Reject a symlink first: a case-sensitive directory can hold a
      // target that differs from the link only by case. Then compare the canonical target.
      if (fs.lstatSync(filePath).isSymbolicLink()) return fail('invalid');
      const expected = path.join(fs.realpathSync.native(path.dirname(filePath)), path.basename(filePath));
      if (fs.realpathSync.native(filePath).toLowerCase() !== expected.toLowerCase()) return fail('invalid');
    }
    const len = Math.min(Math.max(Number(st.size) || 0, 0), maxBytes);
    const buf = Buffer.allocUnsafe(len);
    let offset = 0;
    while (offset < len) {
      const n = fs.readSync(fd, buf, offset, len - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return { status: 'ok', st, raw: buf.subarray(0, offset).toString('utf8'), truncated: st.size > maxBytes };
  } catch (err) {
    if (err?.code === 'ELOOP') return fail('invalid');
    // Windows can deny opening a directory, or report ENOENT for a dangling link.
    // Check the entry itself before treating an inconclusive read as contention.
    if (IS_WIN && ['ENOENT', 'EACCES', 'EPERM', 'EISDIR'].includes(err?.code)) {
      try {
        if (!fs.lstatSync(filePath).isFile()) return fail('invalid');
      } catch (statErr) {
        if (statErr?.code === 'ENOENT') return fail('missing');
      }
    } else if (err?.code === 'ENOENT') {
      return fail('missing');
    }
    return fail('error');
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

/**
 * Parse a PID lock record.
 *
 * @param {string | null} raw
 * @returns {{ pid: number, token?: string } | null} `null` when the record names no valid owner PID
 */
export function parseLockOwner(raw) {
  try {
    const owner = JSON.parse(String(raw));
    return owner && Number.isInteger(owner.pid) && owner.pid > 0 ? owner : null;
  } catch {
    return null;
  }
}

/** @returns {string} a token that identifies one acquisition by this process */
export function createLockToken() {
  return `${process.pid}-${Date.now()}-${crypto.randomBytes(8).toString('hex')}`;
}

/**
 * Create a PID lockfile once, with `O_CREAT | O_EXCL` and mode 0600. A lockfile that was created but
 * could not be written is removed.
 *
 * @param {string} lockPath
 * @param {string} token
 * @returns {{ ok: true } | { ok: false, error: Error & { code?: string }, opened: boolean }}
 * @feature config-writes
 * @boundary Creates an exclusive 0600 PID lockfile and removes it again if the owner record cannot be written.
 */
export function tryCreateLockFile(lockPath, token) {
  let fd = null;
  let opened = false;
  try {
    fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
    opened = true;
    const buf = Buffer.from(JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }) + '\n', 'utf8');
    let offset = 0;
    while (offset < buf.length) {
      const written = fs.writeSync(fd, buf, offset, buf.length - offset);
      if (written <= 0) throw Object.assign(new Error('Short write while writing lock payload'), { code: 'EIO' });
      offset += written;
    }
    fs.closeSync(fd);
    return { ok: true };
  } catch (error) {
    if (opened) {
      try {
        fs.closeSync(/** @type {number} */ (fd));
      } catch {}
      try {
        fs.unlinkSync(lockPath);
      } catch {}
    }
    return { ok: false, error, opened };
  }
}

/**
 * Remove a PID lockfile only when it still carries this process's PID and `token`.
 *
 * @param {string} lockPath
 * @param {string} token
 * @feature config-writes
 * @boundary Removes a PID lockfile only when its owner record matches this process and token.
 */
export function releaseFileLock(lockPath, token) {
  const owner = parseLockOwner(readRegularFileNoFollowSafe(lockPath).raw);
  if (owner?.pid !== process.pid || owner.token !== token) return;
  try {
    fs.unlinkSync(lockPath);
  } catch {}
}

/**
 * Take an exclusive PID lockfile, waiting up to `timeoutMs`. The caller owns the staleness policy:
 * `reclaim()` runs on contention and returns `true` after it removed a stale lock.
 *
 * @param {string} lockPath
 * @param {{ timeoutMs: number, retryMs?: number, reclaim?: () => boolean }} opts
 * @returns {{ ok: true, release: () => void } | { ok: false, reason: 'timeout' | 'error', error: Error & { code?: string } }}
 */
export function acquireFileLock(lockPath, { timeoutMs, retryMs = 20, reclaim }) {
  const token = createLockToken();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const attempt = tryCreateLockFile(lockPath, token);
    if (attempt.ok === true) return { ok: true, release: () => releaseFileLock(lockPath, token) };
    if (attempt.opened || attempt.error?.code !== 'EEXIST') return { ok: false, reason: 'error', error: attempt.error };
    if (reclaim?.()) continue;
    if (Date.now() >= deadline) return { ok: false, reason: 'timeout', error: attempt.error };
    sleepSyncMs(Math.min(retryMs, deadline - Date.now()));
  }
}
