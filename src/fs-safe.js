// Shared atomic file writes and filesystem safety helpers (Issue #268)

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { assertAtomicDestination, checkAtomicAlias, stageHasPosixNames, lockWriteTarget, stagePrefix, reapAbandonedStages } from './atomic-stage.js';
import { retryWinTransient, sleepSyncMs } from './file-lock.js';
import { publishNoReplace, isHardLinkUnavailable } from './publish-no-replace.js';
import { CACHE_COORD_DIR_NAME, coordParentCandidates, isWindowsCoordMarkerPotentiallyUnreadable, withLockedCoordParent } from './coord-parents.js';
import { isAsyncCacheWipeLockHeld, runCacheWipeLockAsync } from './cache-wipe-lock-async.js';

export { sleepSyncMs };
const IS_WIN = process.platform === 'win32';
const RETRYABLE_WIN_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const IGNORABLE_FSYNC_CODES = new Set(['EINVAL', 'EROFS', 'EPERM', 'ENOTSUP', 'ENOSYS', 'EBADF']);
export const BACKUP_FSYNC_FALLBACK_CODES = new Set(['EINVAL', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EROFS']);
if (IS_WIN) BACKUP_FSYNC_FALLBACK_CODES.add('EPERM');
const WIN_RETRY_DELAYS_MS = [10, 25, 50];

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

function writeConflict() {
  return Object.assign(new Error('File changed before commit. Read the current file and retry.'), { code: 'ECONFLICT' });
}

/** Hash the bytes of one regular file. Only a missing entry returns null. */
export function readFileHash(filePath, fsOps = fs) {
  // Reject special files before open: even a nonblocking read-only open can wake a FIFO writer.
  const entry = fsOps.lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
  if (!entry) return null;
  if (!entry.isFile()) throw writeConflict();
  return hashFileSnapshot(filePath, entry, fsOps);
}

/**
 * @param {string} filePath
 * @param {{dev: bigint, ino: bigint, ctimeNs: bigint, size: bigint}} entry
 * @param {typeof fs} fsOps
 */
function hashFileSnapshot(filePath, entry, fsOps) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) |
    (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOCTTY || 0);
  let fd;
  try {
    fd = fsOps.openSync(filePath, flags, 0o600);
    const opened = fsOps.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino ||
        opened.ctimeNs !== entry.ctimeNs || opened.size !== entry.size) throw writeConflict();
    // Windows can follow a link on open. Check the leaf against the descriptor before reading.
    if (!fs.constants.O_NOFOLLOW) {
      const leaf = fsOps.lstatSync(filePath, { bigint: true });
      if (!leaf.isFile() || leaf.dev !== opened.dev || leaf.ino !== opened.ino) throw writeConflict();
    }
    const hash = crypto.createHash('sha256');
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let count;
    let size = 0n;
    while ((count = fsOps.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      size += BigInt(count);
      if (size > opened.size) throw writeConflict();
      hash.update(chunk.subarray(0, count));
    }
    const current = fsOps.lstatSync(filePath, { bigint: true });
    if (size !== opened.size || !current.isFile() || current.dev !== opened.dev || current.ino !== opened.ino ||
        current.ctimeNs !== opened.ctimeNs || current.size !== opened.size) throw writeConflict();
    return hash.digest('hex');
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ELOOP') throw writeConflict();
    throw err;
  } finally {
    if (fd !== undefined) fsOps.closeSync(fd);
  }
}

/**
 * Atomically write a file using an exclusive sibling temp file (`O_CREAT | O_EXCL | O_WRONLY`),
 * explicit POSIX permissions (default `0600`), best-effort `fsync`, atomic `rename`,
 * bounded Windows rename retries, and temp-file cleanup on failure. Pass the SHA-256 from the
 * original read to serialize guarded writers, or null to require an atomic create.
 * For writers outside this protocol the hash check is best-effort: an external rename
 * can land after the last check and before our rename. See docs/configuration.md.
 *
 * @param {string} destPath
 * @param {string | Buffer | Uint8Array} data
 * @param {{
 *   mode?: number,
 *   encoding?: string,
 *   expectedHash?: string | null,
 *   stageIndex?: Map<string, Map<string, { name: string, pid: number }[]>>,
 *   mkdir?: boolean,
 *   publishExclusive?: (staged: string, dest: string) => void,
 *   beforePublish?: () => void,
 *   fsync?: boolean,
 *   ignorableFsyncCodes?: ReadonlySet<string>,
 *   tmpPrefix?: string,
 *   publishStaged?: (tempPath: string) => void,
 *   retries?: number,
 *   retryDelaysMs?: number[],
 *   fsOps?: typeof fs,
 *   platform?: string,
 * }} [opts]
 * @feature config-writes
 * @boundary Atomically writes files via exclusive sibling temp files (O_CREAT|O_EXCL), explicit POSIX mode 0600, fsync, and bounded Windows rename retries.
 */
export function writeFileAtomic(destPath, data, opts = {}) {
  assertAtomicDestination(destPath);
  const fsOps = opts.fsOps || fs;
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const isWin = platform === 'win32';
  const safeMode = (Number(opts.mode ?? 0o600) & 0o777) || 0o600;
  const encoding = typeof opts.encoding === 'string' ? opts.encoding : 'utf8';
  const shouldMkdir = opts.mkdir !== false;
  const shouldFsync = opts.fsync !== false;
  const retryDelays = opts.retryDelaysMs ?? WIN_RETRY_DELAYS_MS;
  const maxRetries =
    Number.isFinite(opts.retries) && opts.retries >= 0
      ? Math.min(Math.trunc(opts.retries), retryDelays.length)
      : retryDelays.length;

  const dir = path.dirname(destPath);
  const basePrefix = sanitizeTmpPrefix(opts.tmpPrefix);
  const prefix = opts.expectedHash === undefined ? basePrefix : stagePrefix(destPath, basePrefix);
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
  let failure = null;
  let cleanupError = null;
  let release = null;

  try {
    const alias = checkAtomicAlias(destPath);
    if (shouldMkdir) {
      fsOps.mkdirSync(dir, { recursive: true });
    }

    if (opts.expectedHash !== undefined) reapAbandonedStages(dir, prefix, fsOps, opts.stageIndex);
    fd = fsOps.openSync(tmpPath, writeFlags, safeMode);
    createdTmp = true;
    const createOnly = opts.expectedHash === null ||
      (opts.expectedHash === undefined && !opts.publishExclusive && !opts.publishStaged && alias === 'missing' && !stageHasPosixNames(fd, dir));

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
        if (!(opts.ignorableFsyncCodes ?? IGNORABLE_FSYNC_CODES).has(fsyncErr?.code || '')) {
          throw fsyncErr;
        }
      }
    }

    fsOps.closeSync(fd);
    fd = null;

    if (typeof opts.expectedHash === 'string' || (!createOnly && alias === 'exists')) {
      // An exclusive publisher never renames over the target: a restore replaces a moved-aside link.
      release = lockWriteTarget(destPath, { isWin, requireFile: !opts.publishExclusive });
    }
    let attempt = 0;
    while (true) {
      try {
        opts.beforePublish?.();
        if (opts.publishExclusive) {
          // Publish the complete file only if the destination is still absent.
          // The finally block removes the staging name.
          opts.publishExclusive(tmpPath, destPath);
          break;
        }
        if (opts.publishStaged) {
          if (alias === 'exists') checkAtomicAlias(destPath);
          opts.publishStaged(tmpPath);
          break;
        }
        if (createOnly) {
          // A hard link publishes complete bytes only while the destination is absent.
          try {
            fsOps.linkSync(tmpPath, destPath);
          } catch (linkErr) {
            if (!isHardLinkUnavailable(linkErr?.code)) throw linkErr;
            publishNoReplace(tmpPath, destPath);
            renamed = true;
          }
          break;
        }
        if (alias === 'exists') checkAtomicAlias(destPath);
        if (opts.expectedHash !== undefined && readFileHash(destPath, fsOps) !== opts.expectedHash) {
          throw writeConflict();
        }
        fsOps.renameSync(tmpPath, destPath);
        renamed = true;
        break;
      } catch (renameErr) {
        if (createOnly && (renameErr?.code === 'EEXIST' ||
            fsOps.lstatSync(destPath, { throwIfNoEntry: false }))) throw writeConflict();
        if (isWin && RETRYABLE_WIN_RENAME_CODES.has(renameErr?.code || '') && attempt < maxRetries) {
          sleepSyncMs(retryDelays[attempt]);
          attempt++;
          continue;
        }
        throw renameErr;
      }
    }
  } catch (err) {
    failure = { error: err };
  } finally {
    release?.();
    if (fd !== null) {
      try {
        fsOps.closeSync(fd);
      } catch {}
    }
    if (createdTmp && !renamed) {
      for (let attempt = 0; ; attempt++) {
        try {
          fsOps.unlinkSync(tmpPath);
          break;
        } catch (err) {
          if (err.code === 'ENOENT') break;
          if (isWin && attempt < maxRetries && RETRYABLE_WIN_RENAME_CODES.has(err.code)) {
            sleepSyncMs(retryDelays[attempt]);
            continue;
          }
          cleanupError = err;
          break;
        }
      }
    }
  }
  if (failure) {
    const err = failure.error;
    if (cleanupError && opts.publishExclusive) {
      const detail = `could not remove staging file ${path.resolve(tmpPath)} (${cleanupError.code || cleanupError.message})`;
      throw Object.assign(new Error(`${err?.message || String(err)}; ${detail}`, { cause: err }), { code: err?.code || 'EIO' });
    }
    throw err;
  }
  if (cleanupError) throw cleanupError;
}

/** Error codes that mean "nothing is at this path" (#557 catch policy). */
export const MISSING_PATH_CODES = new Set(['ENOENT', 'ENOTDIR']);

/**
 * True when `err` says the path is absent (`ENOENT`, `ENOTDIR`). Use it to filter a benign
 * catch instead of swallowing every error: `EACCES`, `EPERM`, `EIO` and `ELOOP` are real failures.
 *
 * @param {unknown} err
 * @returns {boolean}
 */
export function isMissingPathError(err) {
  return MISSING_PATH_CODES.has(/** @type {any} */ (err)?.code);
}

/**
 * Rethrow `err` unless it says the path is absent. For an optional probe or cleanup.
 *
 * @param {unknown} err
 * @returns {void}
 */
export function rethrowUnlessMissing(err) {
  if (!isMissingPathError(err)) throw err;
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
 * @param {{ maxBytes?: number, noFollow?: number, skipTruncated?: boolean }} [opts] `noFollow` is the platform's
 *   `O_NOFOLLOW`; `0` (Windows) selects the canonical-path check instead. With `skipTruncated`, an oversized
 *   file returns an empty string and `truncated: true` without reading its contents.
 * @returns {{ status: 'ok', st: { mtimeMs: number, size: number, ino: number, isFile: () => boolean }, raw: string, bytes: Buffer, truncated: boolean } | { status: 'missing' | 'invalid' | 'error', st: null, raw: null }}
 */
export function readRegularFileNoFollowSafe(filePath, { maxBytes = 8192, noFollow = fs.constants.O_NOFOLLOW, skipTruncated = false } = {}) {
  const fail = (/** @type {'missing' | 'invalid' | 'error'} */ status) => ({ status, st: null, raw: null });
  const flags = fs.constants.O_RDONLY | (noFollow || 0) | (fs.constants.O_NONBLOCK || 0);
  let fd = null;
  const close = () => {
    if (fd !== null) {
      try { fs.closeSync(fd); } finally { fd = null; }
    }
  };
  try {
    // Read-only (no O_CREAT), so the mode never applies. It is explicit because callers pass
    // paths under os.tmpdir(), where an open without an owner-only mode reads as insecure.
    fd = fs.openSync(filePath, flags, 0o600);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return fail('invalid');
    if (!noFollow) {
      // Windows has no O_NOFOLLOW. Reject a symlink first: a case-sensitive directory can hold a
      // target that differs from the link only by case. Then compare the canonical target.
      if (fs.lstatSync(filePath).isSymbolicLink()) return fail('invalid');
      const expected = path.join(fs.realpathSync.native(path.dirname(filePath)), path.basename(filePath)).toLowerCase();
      const resolvesElsewhere = () => fs.realpathSync.native(filePath).toLowerCase() !== expected;
      const resolvedPath = fs.realpathSync.native(filePath);
      if (resolvedPath.toLowerCase() !== expected) {
        const opened = fs.fstatSync(fd, { bigint: true });
        // NTFS GetFinalPathNameByHandleW for a hard-linked file (e.g. writeFileAtomic's linkSync+unlinkSync
        // window) can return a sibling hard link; accept only when both paths are regular files on the same inode.
        const isSameFile = (e) => Boolean(e && !e.isSymbolicLink() && e.isFile() && e.dev === opened.dev && e.ino === opened.ino);
        let sameHardLink = false;
        if (opened.nlink > 1n && isSameFile(fs.lstatSync(filePath, { bigint: true, throwIfNoEntry: false }))) {
          try {
            sameHardLink = isSameFile(fs.lstatSync(resolvedPath, { bigint: true, throwIfNoEntry: false }));
          } catch (err) {
            if (['EPERM', 'EACCES', 'EBUSY'].includes(err?.code || '')) return fail('error');
            throw err;
          }
        }
        if (!sameHardLink) {
          // A file unlinked while open can resolve to `\$Extend\$Deleted\…` (#556). Closing our handle
          // lets Windows finish a pending unlink; vanished -> ENOENT ('missing'), replaced -> 'error'.
          close();
          const entry = fs.lstatSync(filePath, { bigint: true });
          if (entry.isSymbolicLink() || !entry.isFile()) return fail('invalid');
          if (entry.dev !== opened.dev || entry.ino !== opened.ino) return fail('error');
          return fail(resolvesElsewhere() ? 'invalid' : 'error');
        }
      }
    }
    if (skipTruncated && st.size > maxBytes) return { status: 'ok', st, raw: '', bytes: Buffer.alloc(0), truncated: true };
    const len = Math.min(Math.max(Number(st.size) || 0, 0), maxBytes);
    const buf = Buffer.allocUnsafe(len);
    let offset = 0;
    while (offset < len) {
      const n = fs.readSync(fd, buf, offset, len - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const bytes = buf.subarray(0, offset);
    return { status: 'ok', st, raw: bytes.toString('utf8'), bytes, truncated: st.size > maxBytes };
  } catch (err) {
    if (err?.code === 'ELOOP') return fail('invalid');
    // Windows can deny opening a directory, or report ENOENT for a dangling link.
    // Check the entry itself before treating an inconclusive read as contention.
    if ((!noFollow || IS_WIN) && ['ENOENT', 'EACCES', 'EPERM', 'EISDIR'].includes(err?.code)) {
      try {
        close();
        if (!fs.lstatSync(filePath).isFile()) return fail('invalid');
      } catch (statErr) {
        if (statErr?.code === 'ENOENT') return fail('missing');
      }
    } else if (err?.code === 'ENOENT') {
      return fail('missing');
    }
    return fail('error');
  } finally {
    try { close(); } catch {}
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

export const CACHE_WIPE_MARKER_FILE = '.cache-wipe-epoch';
export const CACHE_WIPE_LOCK_FILE = '.cache-wipe.lock';
const CACHE_WIPE_LOCK_STALE_MS = 5_000;
const CACHE_WIPE_LOCK_WAIT_MS = 2_000;
const CACHE_WIPE_LOCK_RETRY_MS = 10;
const CACHE_WIPE_LOCK_WIN_TRANSIENT_LIMIT = 6;
const CACHE_WIPE_LOCK_MAX_RECOVERIES = 4;

/**
 * Resolve `dir` to a canonical coordination key even when `dir` does not yet exist or was just
 * removed by `hm config purge`. Resolves the nearest existing ancestor via `realpathSync.native`
 * so `/var` vs `/private/var` and on-disk canonical casing resolve consistently across processes
 * (preserving distinct case-sensitive APFS directory names while collapsing case-insensitive aliases).
 *
 * @param {string} dir
 * @returns {string}
 */
function computeCacheCoordKey(dir) {
  const resolved = path.resolve(dir);
  const tail = [];
  let cursor = resolved;
  let canonicalBase = resolved;
  for (let depth = 0; depth < 64; depth++) {
    try {
      canonicalBase =
        typeof fs.realpathSync?.native === 'function'
          ? fs.realpathSync.native(cursor)
          : fs.realpathSync(cursor);
      break;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      tail.push(path.basename(cursor));
      cursor = parent;
    }
  }
  const full = tail.length > 0 ? path.join(canonicalBase, ...tail.reverse()) : canonicalBase;
  const normalized = IS_WIN ? full.toLowerCase() : full;
  return crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 32);
}

function validateCoordDirEntry(coordDir) {
  let st;
  try {
    st = fs.lstatSync(coordDir);
  } catch (err) {
    return { status: err?.code === 'ENOENT' ? 'missing' : 'error' };
  }
  if (!st || st.isSymbolicLink() || !st.isDirectory()) {
    return { status: 'unsafe' };
  }
  if (!IS_WIN && typeof process.getuid === 'function') {
    if (st.uid !== process.getuid() || (st.mode & 0o077) !== 0) {
      return { status: 'unsafe' };
    }
  }
  return { status: 'ok', path: coordDir };
}

function tryPrepareCoordDirInParent(parentDir, create) {
  const coordDir = path.join(parentDir, CACHE_COORD_DIR_NAME);
  if (!create) {
    return validateCoordDirEntry(coordDir);
  }
  try {
    fs.mkdirSync(coordDir, { mode: 0o700 });
  } catch (err) {
    if (err?.code === 'EACCES' || err?.code === 'EPERM' || err?.code === 'EROFS') {
      return { status: 'unwritable' };
    }
    if (err?.code !== 'EEXIST') {
      return { status: 'error' };
    }
  }
  return validateCoordDirEntry(coordDir);
}

/**
 * Inspect or create the private per-user coordination directory for `dir`.
 * On POSIX, prefers `<dirname(dir)>/.hm-coord-<uid>` so processes sharing a cache root with different
 * `TMPDIR` values share locks and wipe epochs while keeping them outside the removable target
 * directory (`hm config purge` uses plain non-recursive `rmdirSync()`).
 * When the target's parent directory is read-only (e.g. a writable mounted `/config` under
 * read-only `/`), falls back to `<homedir>/.hm-coord-<uid>`. It never uses `os.tmpdir()`; with no trusted
 * parent it returns `null` (storage unavailable). Windows uses the OS account profile.
 *
 * Security: uses non-recursive `mkdirSync(coordDir, { mode: 0o700 })` and NEVER calls `chmodSync`
 * on an existing path. If an existing coord directory fails ownership/mode/symlink validation,
 * returns `null` immediately without falling back.
 *
 * @param {string} dir
 * @param {{ create?: boolean }} [opts]
 * @returns {string | null}
 */
function ensureCacheCoordDir(dir, opts = {}) {
  try {
    const resolvedDir = path.resolve(dir);
    const rawParent = path.dirname(resolvedDir);
    if (!rawParent || rawParent === resolvedDir) return null;

    const create = Boolean(opts.create);
    const candidateParents = coordParentCandidates(rawParent, create);

    for (const parent of candidateParents) {
      const res = tryPrepareCoordDirInParent(parent, create);
      if (res.status === 'ok' && res.path) return res.path;
      if (res.status === 'unsafe') return null;
      // On `unwritable` (create mode) or `missing` (read mode), try the next fallback parent.
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Return the external lockfile path used by `withCacheWipeLock(dir, ...)` for `dir`.
 * Pass `{ create: true }` when the caller intends to create the coordination directory first.
 *
 * @param {string} dir
 * @param {{ create?: boolean }} [opts]
 * @returns {string | null}
 */
export function getCacheWipeLockPath(dir, opts = {}) {
  if (!dir || typeof dir !== 'string') return null;
  const coordDir = ensureCacheCoordDir(dir, { create: Boolean(opts?.create) });
  if (!coordDir) return null;
  return path.join(coordDir, `lock-${computeCacheCoordKey(dir)}.lock`);
}

/**
 * Pure coordination lock identity for `dir` (without creating directories on disk), used to
 * detect whether two distinct path strings would serialize on the exact same lockfile.
 *
 * @param {string} dir
 * @returns {string | null}
 */
export function getCacheWipeLockIdentity(dir) {
  if (!dir || typeof dir !== 'string') return null;
  const resolvedDir = path.resolve(dir);
  const rawParent = path.dirname(resolvedDir);
  if (!rawParent || rawParent === resolvedDir) return null;
  return computeCacheCoordKey(resolvedDir);
}

/**
 * Read a lock or epoch record (at most 256 bytes) through one descriptor, so the type and size
 * checks apply to the same file that is read.
 *
 * @param {string} filePath
 * @returns {{ raw: string, mtimeMs: number } | null} `null` unless `filePath` is a small regular file
 */
function readSmallRecord(filePath) {
  const res = readRegularFileNoFollowSafe(filePath, { maxBytes: 256 });
  if (res.status !== 'ok' || res.truncated) return null;
  return { raw: res.raw.trim(), mtimeMs: res.st.mtimeMs };
}

/**
 * @param {string} dir
 * @returns {{ status: 'ok' | 'unavailable', marker: string | null }}
 */
export function readCacheWipeMarkerState(dir) {
  if (!dir || typeof dir !== 'string') return { status: 'ok', marker: null };
  try {
    const resolvedDir = path.resolve(dir);
    const rawParent = path.dirname(resolvedDir);
    if (!rawParent || rawParent === resolvedDir) return { status: 'ok', marker: null };
    const key = computeCacheCoordKey(resolvedDir);
    let sawParent = false;
    for (const parent of coordParentCandidates(rawParent, false)) {
      sawParent = true;
      const check = tryPrepareCoordDirInParent(parent, false);
      if (check.status === 'missing') continue;
      if (check.status !== 'ok' || !check.path) return { status: 'unavailable', marker: null };
      const rec = readRegularFileNoFollowSafe(path.join(check.path, `epoch-${key}.txt`), { maxBytes: 256 });
      if (rec.status === 'missing') continue;
      if (rec.status !== 'ok' || rec.truncated) return { status: 'unavailable', marker: null };
      const val = rec.raw.trim();
      if (val) return { status: 'ok', marker: val };
    }
    if (!sawParent && isWindowsCoordMarkerPotentiallyUnreadable()) return { status: 'unavailable', marker: null };
    return { status: 'ok', marker: null };
  } catch {
    return { status: 'unavailable', marker: null };
  }
}

/**
 * Read the cross-process cache wipe epoch marker for `dir` from external coordination storage.
 * @param {string} dir
 * @returns {string | null}
 */
export function readCacheWipeMarker(dir) {
  return readCacheWipeMarkerState(dir).marker;
}

/**
 * Compare a previously captured wipe marker (`startMarker`) with the current marker (`currentMarker`).
 *
 * @param {string | null | undefined} startMarker
 * @param {string | null | undefined} currentMarker
 * @returns {boolean}
 */
export function isCacheWipeMarkerUnchanged(startMarker, currentMarker) {
  return startMarker === currentMarker;
}

/**
 * Return `true` when `dir`'s wipe/purge epoch changed since `startMarker` was captured, or when
 * the wipe marker cannot be verified (fail-closed so stale cached data is never reused blindly).
 *
 * @param {string} dir
 * @param {string | null | undefined} startMarker
 * @returns {boolean}
 */
export function hasCacheWipeOccurred(dir, startMarker) {
  const state = readCacheWipeMarkerState(dir);
  if (state.status === 'unavailable') return true;
  return !isCacheWipeMarkerUnchanged(startMarker, state.marker);
}

/**
 * Atomically write a new cross-process cache wipe epoch marker (`0600`) in external coordination
 * storage for `dir`.
 *
 * @param {string} dir
 * @returns {string | null}
 */
export function writeCacheWipeMarker(dir) {
  if (!dir || typeof dir !== 'string') return null;
  try {
    const coordDir = ensureCacheCoordDir(dir, { create: true });
    if (!coordDir) return null;
    const markerPath = path.join(coordDir, `epoch-${computeCacheCoordKey(dir)}.txt`);
    const st = fs.existsSync(markerPath) ? fs.lstatSync(markerPath) : null;
    if (st && (st.isSymbolicLink() || !st.isFile())) return null;
    const token = `${Date.now()}:${crypto.randomBytes(8).toString('hex')}`;
    writeFileAtomic(markerPath, `${token}\n`, { mode: 0o600, tmpPrefix: '.wipe-epoch' });
    return token;
  } catch {
    return null;
  }
}

function validateTargetDirForLock(resolvedDir, requireExistingDir) {
  try {
    const dirSt = fs.lstatSync(resolvedDir);
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
      return { ok: false, reason: 'Refused symlink or non-directory lock target' };
    }
    return { ok: true };
  } catch (err) {
    if (err?.code === 'ENOENT') {
      if (requireExistingDir) {
        return { ok: false, reason: 'Target directory no longer exists' };
      }
      return { ok: true };
    }
    return { ok: false, reason: err?.message || 'Unable to inspect lock target directory' };
  }
}

function handleLockUnavailable(opts, reason, code = 'LOCK_BUSY') {
  if (code === 'LOCK_BUSY') {
    if (typeof opts?.onBusy === 'function') return opts.onBusy(reason, code);
    return opts?.busyValue;
  }
  if (typeof opts?.onError === 'function') return opts.onError(reason, code);
  if (typeof opts?.onBusy === 'function') return opts.onBusy(reason, code);
  return opts?.busyValue;
}

/**
 * Acquire the exclusive recovery guard (`recoverPath`) via a single atomic `O_CREAT|O_EXCL`.
 * If a recovery guard already exists, leave it in place rather than renaming or replacing it
 * non-atomically, preserving strict mutual exclusion even under concurrent recovery attempts.
 *
 * @param {string} recoverPath
 * @returns {string | null} The owned guard payload if acquired, or `null`.
 */
function acquireRecoveryGuard(recoverPath) {
  const token = crypto.randomBytes(8).toString('hex');
  const payload = `${process.pid}:${token}`;
  let fd = null;
  try {
    fd = fs.openSync(recoverPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
    try {
      fs.writeFileSync(fd, `${payload}\n`, 'utf8');
    } finally {
      fs.closeSync(fd);
      fd = null;
    }
    return payload;
  } catch {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    return null;
  }
}

/**
 * Attempt serialized stale-lock recovery under an exclusive `.recover.lock` guard so two competing
 * processes can never both observe the same dead owner and have the second unlink the first's
 * newly acquired live lock.
 *
 * @param {string} lockPath
 * @param {string} recoverPath
 * @returns {boolean} `true` if a confirmed dead/corrupt stale lock was safely removed.
 */
function trySerializedStaleLockRecovery(lockPath, recoverPath) {
  const recoverPayload = acquireRecoveryGuard(recoverPath);
  if (!recoverPayload) return false;

  try {
    const record = readSmallRecord(lockPath);
    if (!record || Date.now() - record.mtimeMs <= CACHE_WIPE_LOCK_STALE_MS) return false;
    const match = /^(\d+):/.exec(record.raw);
    const canReclaim = !match || !isPidAlive(Number(match[1]));
    if (!canReclaim) return false;
    retryWinTransient(() => fs.unlinkSync(lockPath), IS_WIN);
    return true;
  } catch {
    return false;
  } finally {
    try {
      if (readSmallRecord(recoverPath)?.raw === recoverPayload) {
        retryWinTransient(() => fs.unlinkSync(recoverPath), IS_WIN);
      }
    } catch {}
  }
}

/**
 * Run `fn` under a short exclusive external per-directory lockfile (`O_CREAT|O_EXCL`, `0600`)
 * so cross-process cache wipes, purges, and cache writers serialize their final epoch check and
 * commit without creating dotfiles inside the target directory.
 *
 * Fail-closed guarantees:
 * - Never calls `fn` if `dir` is a symlink or non-directory (verified both before and after
 *   acquiring the lock), or if the lock cannot be acquired due to contention or I/O errors.
 * - Never reclaims a lock owned by a live PID regardless of age, serializes dead-owner stale-lock
 *   recovery under an exclusive recovery lock, and verifies its own ownership token before unlinking.
 *
 * @template T
 * @param {string} dir
 * @param {() => T} fn
 * @param {{ busyValue?: any, onBusy?: (reason?: string, code?: string) => any, onError?: (reason?: string, code?: string) => any, requireExistingDir?: boolean, waitMs?: number }} [opts]
 * @returns {T | any}
 */
export function withCacheWipeLock(dir, fn, opts = {}) {
  if (!dir || typeof dir !== 'string') {
    return handleLockUnavailable(opts, 'Invalid target directory', 'UNSAFE_TARGET');
  }
  const resolvedDir = path.resolve(dir);
  const requireExistingDir = Boolean(opts?.requireExistingDir);
  const preCheck = validateTargetDirForLock(resolvedDir, requireExistingDir);
  if (!preCheck.ok) {
    return handleLockUnavailable(opts, preCheck.reason, 'UNSAFE_TARGET');
  }

  const coordKey = computeCacheCoordKey(resolvedDir);
  if (isAsyncCacheWipeLockHeld(coordKey)) {
    return handleLockUnavailable(opts, 'Cache directory is locked by an active async operation in this process', 'LOCK_BUSY');
  }

  const coordDir = ensureCacheCoordDir(resolvedDir, { create: true });
  if (!coordDir) {
    return handleLockUnavailable(
      opts,
      'Unable to access private cache coordination directory',
      'STORAGE_UNAVAILABLE'
    );
  }

  const lockPath = path.join(coordDir, `lock-${coordKey}.lock`);
  const recoverPath = path.join(coordDir, `lock-${coordKey}.recover.lock`);
  const lockToken = crypto.randomBytes(8).toString('hex');
  const lockPayload = `${process.pid}:${lockToken}`;
  const waitMs =
    typeof opts?.waitMs === 'number' && Number.isFinite(opts.waitMs) && opts.waitMs >= 0
      ? opts.waitMs
      : CACHE_WIPE_LOCK_WAIT_MS;
  const deadline = Date.now() + waitMs;
  let acquired = false;
  let ioErrorReason = null;
  let transientWinErrors = 0;
  let recoveries = 0;

  try {
    for (;;) {
      try {
        const fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
        try {
          fs.writeFileSync(fd, `${lockPayload}\n`, 'utf8');
        } finally {
          fs.closeSync(fd);
        }
        acquired = true;
        break;
      } catch (err) {
        if (err?.code !== 'EEXIST') {
          if (
            IS_WIN &&
            RETRYABLE_WIN_RENAME_CODES.has(err?.code || '') &&
            transientWinErrors < CACHE_WIPE_LOCK_WIN_TRANSIENT_LIMIT
          ) {
            transientWinErrors++;
            const remaining = deadline - Date.now();
            if (remaining > 0) {
              sleepSyncMs(Math.min(CACHE_WIPE_LOCK_RETRY_MS * transientWinErrors, remaining));
              continue;
            }
          }
          ioErrorReason = err?.message || `Failed to acquire cache lock (${err?.code || 'error'})`;
          break;
        }
        try {
          const lst = fs.lstatSync(lockPath);
          if (
            !lst.isSymbolicLink() &&
            lst.isFile() &&
            Date.now() - lst.mtimeMs > CACHE_WIPE_LOCK_STALE_MS &&
            recoveries < CACHE_WIPE_LOCK_MAX_RECOVERIES &&
            trySerializedStaleLockRecovery(lockPath, recoverPath)
          ) {
            recoveries++;
            continue;
          }
        } catch {}
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        sleepSyncMs(Math.min(CACHE_WIPE_LOCK_RETRY_MS, remaining));
      }
    }

    if (!acquired) {
      return handleLockUnavailable(
        opts,
        ioErrorReason || 'Cache directory is locked by another hm process',
        ioErrorReason ? 'STORAGE_UNAVAILABLE' : 'LOCK_BUSY'
      );
    }

    // Re-validate the target directory after acquiring the lock so a symlink swap before lock
    // acquisition can never invoke `fn` against an unsafe root.
    const postCheck = validateTargetDirForLock(resolvedDir, requireExistingDir);
    if (!postCheck.ok) {
      return handleLockUnavailable(opts, postCheck.reason, 'UNSAFE_TARGET');
    }

    return withLockedCoordParent(coordDir, fn);
  } finally {
    if (acquired) {
      try {
        if (readSmallRecord(lockPath)?.raw === lockPayload) {
          retryWinTransient(() => fs.unlinkSync(lockPath), IS_WIN);
        }
      } catch {}
    }
  }
}

/**
 * Non-blocking async cache wipe lock for TUI and async event-loop callers (warms Windows coord
 * parent asynchronously, uses timer-based contention/release retries honoring `opts.signal`, and
 * holds the exclusive lock until `fn()` settles).
 *
 * @template T
 * @param {string} dir
 * @param {() => T | Promise<T>} fn
 * @param {{ busyValue?: any, onBusy?: (reason?: string, code?: string) => any, onError?: (reason?: string, code?: string) => any, requireExistingDir?: boolean, waitMs?: number, signal?: AbortSignal | null, unref?: boolean }} [opts]
 * @returns {Promise<T | any>}
 */
export function withCacheWipeLockAsync(dir, fn, opts = {}) {
  return runCacheWipeLockAsync({ validateTargetDirForLock, handleLockUnavailable, ensureCacheCoordDir, computeCacheCoordKey, readSmallRecord, acquireRecoveryGuard, isPidAlive }, dir, fn, opts);
}
