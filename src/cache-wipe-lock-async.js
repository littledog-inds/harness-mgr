// Non-blocking async cache wipe lock implementation (#1092).
// Kept in a dedicated module to stay within src/fs-safe.js's size ratchet while sharing lock primitives.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { prepareCoordParentAsync, runWithoutSyncWindowsCoordParent, withLockedCoordParent } from './coord-parents.js';

const IS_WIN = process.platform === 'win32';
const RETRYABLE_WIN_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const WIN_UNLINK_RETRY_DELAYS_MS = [10, 25, 50, 100];
const CACHE_WIPE_LOCK_STALE_MS = 5_000;
const CACHE_WIPE_LOCK_WAIT_MS = 2_000;
const CACHE_WIPE_LOCK_RETRY_MS = 10;
const CACHE_WIPE_LOCK_WIN_TRANSIENT_LIMIT = 6;
const CACHE_WIPE_LOCK_MAX_RECOVERIES = 4;

/** Per-directory keys currently owned by an active `withCacheWipeLockAsync` call in this process (key -> lockPayload). */
const heldAsyncLockOwners = new Map();

/**
 * Return `true` when an async cache wipe lock for `coordKey` is currently held in this process,
 * so synchronous `withCacheWipeLock` callers fail fast (`LOCK_BUSY`) instead of deadlocking the
 * single-threaded event loop waiting for the async owner to release.
 *
 * @param {string} coordKey
 * @returns {boolean}
 */
export function isAsyncCacheWipeLockHeld(coordKey) {
  return heldAsyncLockOwners.has(coordKey);
}

/**
 * Timer-based sleep that yields to the event loop and settles immediately on AbortSignal.
 *
 * @param {number} ms
 * @param {AbortSignal | null | undefined} signal
 * @returns {Promise<boolean>} `true` if the timer elapsed, `false` if aborted.
 */
function sleepAsyncMs(ms, signal) {
  if (signal?.aborted) return Promise.resolve(false);
  const delay = Math.max(1, Math.min(Math.ceil(ms), 250));
  return new Promise((resolve) => {
    let settled = false;
    /** @type {any} */
    let timer = null;
    const finish = (completed) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal) {
        try {
          signal.removeEventListener?.('abort', onAbort);
        } catch {
          /* Signal listener cleanup is best-effort after settlement. */
        }
      }
      resolve(completed);
    };
    const onAbort = () => finish(false);
    if (signal) signal.addEventListener?.('abort', onAbort, { once: true });
    timer = setTimeout(() => finish(true), delay);
  });
}

/**
 * Unlink `filePath` with non-blocking timer retries for transient Windows sharing/AV locks.
 *
 * @param {string} filePath
 */
async function unlinkWithAsyncRetry(filePath) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.unlinkSync(filePath);
      return;
    } catch (err) {
      if (err?.code === 'ENOENT') return;
      if (!IS_WIN || !RETRYABLE_WIN_CODES.has(err?.code || '') || attempt >= WIN_UNLINK_RETRY_DELAYS_MS.length) {
        throw err;
      }
      await sleepAsyncMs(WIN_UNLINK_RETRY_DELAYS_MS[attempt], null);
    }
  }
}

/**
 * Capture the coordination directory's non-following identity so we can fail closed if it is
 * replaced, symlinked, or loses private ownership/permissions during an async contention wait.
 *
 * @param {string} coordDir
 * @returns {{ dev: bigint, ino: bigint, uid: bigint, mode: bigint, birthtimeNs: bigint } | null}
 */
function captureCoordDirIdentity(coordDir) {
  let st;
  try {
    st = fs.lstatSync(coordDir, { bigint: true });
  } catch {
    return null;
  }
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return null;
  if (!IS_WIN && typeof process.getuid === 'function') {
    if (st.uid !== BigInt(process.getuid()) || (st.mode & 0o077n) !== 0n) return null;
  }
  return {
    dev: st.dev,
    ino: st.ino,
    uid: st.uid,
    mode: st.mode,
    birthtimeNs: typeof st.birthtimeNs === 'bigint' ? st.birthtimeNs : 0n,
  };
}

/**
 * @param {string} coordDir
 * @param {{ dev: bigint, ino: bigint, uid: bigint, mode: bigint, birthtimeNs: bigint }} expected
 * @returns {boolean}
 */
function isSameCoordDirIdentity(coordDir, expected) {
  const cur = captureCoordDirIdentity(coordDir);
  if (!cur) return false;
  return (
    cur.dev === expected.dev &&
    cur.ino === expected.ino &&
    cur.uid === expected.uid &&
    cur.mode === expected.mode &&
    cur.birthtimeNs === expected.birthtimeNs
  );
}

/**
 * Non-blocking serialized stale-lock recovery using timer-based Windows unlink retries.
 *
 * @param {string} lockPath
 * @param {string} recoverPath
 * @param {(p: string) => string | null} acquireRecoveryGuard
 * @param {(p: string) => { raw: string, mtimeMs: number } | null} readSmallRecord
 * @returns {Promise<boolean>}
 */
async function trySerializedStaleLockRecoveryAsync(lockPath, recoverPath, acquireRecoveryGuard, readSmallRecord, isPidAlive) {
  const recoverPayload = acquireRecoveryGuard(recoverPath);
  if (!recoverPayload) return false;
  try {
    const record = readSmallRecord(lockPath);
    if (!record || Date.now() - record.mtimeMs <= CACHE_WIPE_LOCK_STALE_MS) return false;
    const match = /^(\d+):/.exec(record.raw);
    const canReclaim = !match || !isPidAlive(Number(match[1]));
    if (!canReclaim) return false;
    await unlinkWithAsyncRetry(lockPath);
    return true;
  } catch {
    return false;
  } finally {
    try {
      if (readSmallRecord(recoverPath)?.raw === recoverPayload) {
        await unlinkWithAsyncRetry(recoverPath);
      }
    } catch {
      /* Recovery guard cleanup is best-effort after settlement. */
    }
  }
}

/**
 * Create a new exclusive lockfile (`O_CREAT|O_EXCL`, `0600`) and write `lockPayload`. Registers
 * `coordKey` in `heldAsyncLockKeys` synchronously before returning so competing in-process sync
 * callers cannot race a microtask yield. If writing or closing fails after creation, immediately
 * unlinks that exact inode so no orphan lock blocks retries.
 *
 * @param {string} lockPath
 * @param {string} lockPayload
 * @param {string} coordKey
 * @returns {Promise<{ ok: true, error?: undefined } | { ok: false, error: any }>}
 */
async function createLockFileOwnedAsync(lockPath, lockPayload, coordKey) {
  let fd = null;
  let createdStat = null;
  try {
    fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
    createdStat = fs.fstatSync(fd, { bigint: true });
    fs.writeFileSync(fd, `${lockPayload}\n`, 'utf8');
    fs.closeSync(fd);
    fd = null;
    heldAsyncLockOwners.set(coordKey, lockPayload);
    return { ok: true };
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* Descriptor close is best-effort on write failure. */
      }
    }
    if (createdStat) {
      try {
        const cur = fs.lstatSync(lockPath, { bigint: true });
        if (!cur.isSymbolicLink() && cur.isFile() && cur.dev === createdStat.dev && cur.ino === createdStat.ino) {
          await unlinkWithAsyncRetry(lockPath);
        }
      } catch {
        /* Orphan lock cleanup is best-effort on write failure. */
      }
    }
    return { ok: false, error: err };
  }
}

/**
 * Acquire the exclusive per-directory cache wipe lock without blocking the event loop on
 * synchronous PowerShell or `Atomics.wait` contention retries, and hold the lock until `fn()`
 * (synchronous or async) settles.
 *
 * @template T
 * @param {{
 *   validateTargetDirForLock: (resolvedDir: string, requireExistingDir: boolean) => { ok: boolean, reason?: string },
 *   handleLockUnavailable: (opts: any, reason: string, code?: string) => any,
 *   ensureCacheCoordDir: (dir: string, opts?: { create?: boolean }) => string | null,
 *   computeCacheCoordKey: (dir: string) => string,
 *   readSmallRecord: (filePath: string) => { raw: string, mtimeMs: number } | null,
 *   acquireRecoveryGuard: (recoverPath: string) => string | null,
 *   isPidAlive: (pid: number) => boolean,
 * }} deps
 * @param {string} dir
 * @param {() => T | Promise<T>} fn
 * @param {{
 *   busyValue?: any,
 *   onBusy?: (reason?: string, code?: string) => any,
 *   onError?: (reason?: string, code?: string) => any,
 *   requireExistingDir?: boolean,
 *   waitMs?: number,
 *   signal?: AbortSignal | null,
 *   unref?: boolean,
 * }} [opts]
 * @returns {Promise<T | any>}
 * @feature config-writes
 * @boundary Acquires and releases an exclusive 0600 per-directory lockfile under the validated private coordination directory using non-blocking timer retries, holding exclusion until the callback settles.
 */
export async function runCacheWipeLockAsync(deps, dir, fn, opts = {}) {
  const {
    validateTargetDirForLock,
    handleLockUnavailable,
    ensureCacheCoordDir,
    computeCacheCoordKey,
    readSmallRecord,
    acquireRecoveryGuard,
    isPidAlive,
  } = deps;
  const signal = opts?.signal ?? null;

  if (signal?.aborted) return handleLockUnavailable(opts, 'Operation cancelled', 'ABORT_ERR');
  if (!dir || typeof dir !== 'string') return handleLockUnavailable(opts, 'Invalid target directory', 'UNSAFE_TARGET');

  const resolvedDir = path.resolve(dir);
  const requireExistingDir = Boolean(opts?.requireExistingDir);
  const preCheck = validateTargetDirForLock(resolvedDir, requireExistingDir);
  if (!preCheck.ok) return handleLockUnavailable(opts, preCheck.reason || 'Unsafe target directory', 'UNSAFE_TARGET');

  const waitMs =
    typeof opts?.waitMs === 'number' && Number.isFinite(opts.waitMs) && opts.waitMs >= 0
      ? opts.waitMs
      : CACHE_WIPE_LOCK_WAIT_MS;
  const deadline = Date.now() + waitMs;

  // On Windows, a competing writer creating its lockfile right after warmup can invalidate our
  // strict timestamp fingerprint before ensureCacheCoordDir runs; retry async verification within
  // a bounded budget instead of failing immediately with STORAGE_UNAVAILABLE.
  let coordDir = null;
  let coordDirId = null;
  if (IS_WIN) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const parent = await prepareCoordParentAsync(true, { signal, unref: Boolean(opts?.unref) });
      if (signal?.aborted) return handleLockUnavailable(opts, 'Operation cancelled', 'ABORT_ERR');
      if (!parent) break;
      coordDir = runWithoutSyncWindowsCoordParent(() => ensureCacheCoordDir(resolvedDir, { create: true }));
      coordDirId = coordDir ? captureCoordDirIdentity(coordDir) : null;
      if (coordDir && coordDirId) break;
      if (Date.now() >= deadline) break;
      if (!(await sleepAsyncMs(CACHE_WIPE_LOCK_RETRY_MS, signal))) {
        return handleLockUnavailable(opts, 'Operation cancelled', 'ABORT_ERR');
      }
    }
  } else {
    coordDir = ensureCacheCoordDir(resolvedDir, { create: true });
    coordDirId = coordDir ? captureCoordDirIdentity(coordDir) : null;
  }
  if (!coordDir || !coordDirId) {
    return handleLockUnavailable(opts, 'Unable to access private cache coordination directory', 'STORAGE_UNAVAILABLE');
  }

  const coordKey = computeCacheCoordKey(resolvedDir);
  const lockPath = path.join(coordDir, `lock-${coordKey}.lock`);
  const recoverPath = path.join(coordDir, `lock-${coordKey}.recover.lock`);
  const lockPayload = `${process.pid}:${crypto.randomBytes(8).toString('hex')}`;
  let acquired = false;
  let waited = false;
  let ioErrorReason = null;
  let transientWinErrors = 0;
  let recoveries = 0;

  try {
    for (;;) {
      if (signal?.aborted) return handleLockUnavailable(opts, 'Operation cancelled', 'ABORT_ERR');
      if (!isSameCoordDirIdentity(coordDir, coordDirId)) {
        ioErrorReason = 'Cache coordination directory changed during lock acquisition';
        break;
      }
      const attempt = await createLockFileOwnedAsync(lockPath, lockPayload, coordKey);
      if (attempt.ok) {
        acquired = true;
        break;
      }
      const err = attempt.error;
      if (err?.code !== 'EEXIST') {
        if (IS_WIN && RETRYABLE_WIN_CODES.has(err?.code || '') && transientWinErrors < CACHE_WIPE_LOCK_WIN_TRANSIENT_LIMIT) {
          transientWinErrors++;
          const remaining = deadline - Date.now();
          if (remaining > 0) {
            waited = true;
            if (!(await sleepAsyncMs(Math.min(CACHE_WIPE_LOCK_RETRY_MS * transientWinErrors, remaining), signal))) {
              return handleLockUnavailable(opts, 'Operation cancelled', 'ABORT_ERR');
            }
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
          (await trySerializedStaleLockRecoveryAsync(lockPath, recoverPath, acquireRecoveryGuard, readSmallRecord, isPidAlive))
        ) {
          recoveries++;
          continue;
        }
      } catch {
        /* Lockfile may vanish between EEXIST and lstatSync; retry acquisition. */
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      waited = true;
      if (!(await sleepAsyncMs(Math.min(CACHE_WIPE_LOCK_RETRY_MS, remaining), signal))) {
        return handleLockUnavailable(opts, 'Operation cancelled', 'ABORT_ERR');
      }
    }

    if (!acquired) {
      return handleLockUnavailable(
        opts,
        ioErrorReason || 'Cache directory is locked by another hm process',
        ioErrorReason ? 'STORAGE_UNAVAILABLE' : 'LOCK_BUSY'
      );
    }
    if (signal?.aborted) return handleLockUnavailable(opts, 'Operation cancelled', 'ABORT_ERR');
    if (!isSameCoordDirIdentity(coordDir, coordDirId)) {
      return handleLockUnavailable(opts, 'Cache coordination directory changed during lock acquisition', 'STORAGE_UNAVAILABLE');
    }
    // If we waited on contention, re-verify parent trust/selection before trusting the lock:
    // - On Windows: re-run live DACL + ancestor verification (identity alone misses in-place DACL edits).
    // - On POSIX: re-run parent selection so a primary parent that became group-writable cannot
    //   split callers across the old parent and the home-directory fallback.
    if (waited) {
      if (IS_WIN) {
        const reverified = await prepareCoordParentAsync(true, { signal, unref: Boolean(opts?.unref) });
        if (signal?.aborted) return handleLockUnavailable(opts, 'Operation cancelled', 'ABORT_ERR');
        if (!reverified || !isSameCoordDirIdentity(coordDir, coordDirId)) {
          return handleLockUnavailable(opts, 'Cache coordination directory failed post-wait trust verification', 'STORAGE_UNAVAILABLE');
        }
      } else {
        // Recheck with the same `create: true` writer selection rules so a fallback waiter cannot
        // proceed if the primary parent became writable and a new writer selected it instead.
        const reselected = ensureCacheCoordDir(resolvedDir, { create: true });
        if (reselected !== coordDir || !isSameCoordDirIdentity(coordDir, coordDirId)) {
          return handleLockUnavailable(opts, 'Cache coordination parent changed during lock contention', 'STORAGE_UNAVAILABLE');
        }
      }
    }
    const postCheck = validateTargetDirForLock(resolvedDir, requireExistingDir);
    if (!postCheck.ok) return handleLockUnavailable(opts, postCheck.reason || 'Unsafe target directory', 'UNSAFE_TARGET');

    // Hold both exclusion AND the validated active coordination parent (via AsyncLocalStorage)
    // across the full lifetime of `fn()`. Avoid an extra microtask yield when `fn()` is synchronous.
    const res = runWithoutSyncWindowsCoordParent(() => withLockedCoordParent(coordDir, () => fn()));
    return res && typeof /** @type {any} */ (res).then === 'function' ? await res : res;
  } finally {
    if (acquired) {
      try {
        if (readSmallRecord(lockPath)?.raw === lockPayload) {
          await unlinkWithAsyncRetry(lockPath);
        }
      } catch {
        /* Lockfile cleanup is best-effort after callback settlement. */
      } finally {
        if (heldAsyncLockOwners.get(coordKey) === lockPayload) {
          heldAsyncLockOwners.delete(coordKey);
        }
      }
    }
  }
}
