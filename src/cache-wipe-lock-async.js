// Non-blocking async cache wipe lock implementation (#1092).
// Kept in a dedicated module to stay within src/fs-safe.js's size ratchet while sharing lock primitives.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { deferOwnedCleanup, guardsToRelease, matchesExclusiveFile, prepareLockDraft, movedLockIdentity, ownsGuardChain, recoveryCandidates } from './exclusive-file.js';
import { isHardLinkUnavailable, linkOrMoveNoReplaceAsync } from './publish-no-replace.js';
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
const recoveringKeys = new Set();
// Concurrent contenders can await native publication for the same key.
const pendingPublishers = new Map();

/**
 * Return `true` when an async cache wipe lock for `coordKey` is currently held in this process,
 * so synchronous `withCacheWipeLock` callers fail fast (`LOCK_BUSY`) instead of deadlocking the
 * single-threaded event loop waiting for the async owner to release.
 *
 * @param {string} coordKey
 * @returns {boolean}
 */
export function isAsyncCacheWipeLockHeld(coordKey) {
  return heldAsyncLockOwners.has(coordKey) || recoveringKeys.has(coordKey) || pendingPublishers.has(coordKey);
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
 * @param {() => boolean} [owns]
 */
async function unlinkWithAsyncRetry(filePath, owns) {
  for (let attempt = 0; ; attempt++) {
    try {
      if (!owns || owns()) fs.unlinkSync(filePath);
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
 * @param {string} coordKey
 * @param {(p: string) => { raw: string, mtimeMs: number } | null} readSmallRecord
 * @returns {Promise<boolean>}
 */
async function trySerializedStaleLockRecoveryAsync(lockPath, recoverPath, coordKey, readSmallRecord, isPidAlive) {
  if (recoveringKeys.has(coordKey)) return false;
  recoveringKeys.add(coordKey);
  let guards;
  try {
    for (const candidate of recoveryCandidates(recoverPath)) {
      const guard = await createLockFileOwnedAsync(candidate.file, candidate.record);
      if (guard.ok === true) {
        guards = [...candidate.abandoned, { file: candidate.file, identity: guard.identity }];
        break;
      }
      if (guard.error?.code !== 'EEXIST') return false;
    }
    if (!guards) return false;
    const record = readSmallRecord(lockPath);
    if (!record || Date.now() - record.mtimeMs <= CACHE_WIPE_LOCK_STALE_MS) return false;
    const match = /^(\d+):/.exec(record.raw);
    const canReclaim = !match || !isPidAlive(Number(match[1]));
    if (!canReclaim || !ownsGuardChain(guards)) return false;
    await unlinkWithAsyncRetry(lockPath, () => ownsGuardChain(guards));
    return true;
  } catch {
    return false;
  } finally {
    try {
      for (const guard of guardsToRelease(guards || [])) {
        const { file, identity } = guard;
        try {
          await unlinkWithAsyncRetry(file, () => matchesExclusiveFile(file, identity));
        } catch {
          // Only the last guard is ours. Continue to it even if an earlier removal failed.
          if (guard === guards.at(-1)) deferOwnedCleanup(file, identity);
        }
      }
    } finally {
      recoveringKeys.delete(coordKey);
    }
  }
}

/**
 * Register the main lock synchronously before yielding. Recovery guards have no coordKey.
 * @param {string} lockPath
 * @param {string} lockPayload
 * @param {string} [coordKey]
 * @returns {Promise<{ok: true, identity: import('./exclusive-file.js').FileIdentity, waited: boolean} | {ok: false, error: any}>}
 */
async function createLockFileOwnedAsync(lockPath, lockPayload, coordKey) {
  const publishedRecord = `${lockPayload}\n`;
  const { draft, result } = prepareLockDraft(lockPath, publishedRecord);
  let waited = false;
  try {
    if (result.ok === false) return result;
    let identity = { ...result.identity, publishedRecord };
    if (!matchesExclusiveFile(draft, result.identity)) throw new Error('Lock draft changed before publication');
    try {
      fs.linkSync(draft, lockPath);
    } catch (err) {
      if (!isHardLinkUnavailable(err?.code)) throw err;
      waited = true;
      if (coordKey !== undefined) pendingPublishers.set(coordKey, (pendingPublishers.get(coordKey) || 0) + 1);
      try {
        let failure;
        try {
          await linkOrMoveNoReplaceAsync(draft, lockPath);
        } catch (moveError) {
          failure = moveError;
        }
        const checks = movedLockIdentity(draft, lockPath, publishedRecord, result.identity, !failure);
        let step = checks.next();
        while (step.done === false) {
          await sleepAsyncMs(step.value, null);
          step = checks.next();
        }
        if (!step.value) throw failure || new Error('Cannot verify published lock');
        identity = { ...step.value, publishedRecord };
      } finally {
        if (coordKey !== undefined) {
          const remaining = pendingPublishers.get(coordKey) - 1;
          if (remaining) pendingPublishers.set(coordKey, remaining);
          else pendingPublishers.delete(coordKey);
        }
      }
    }
    if (coordKey !== undefined) heldAsyncLockOwners.set(coordKey, lockPayload);
    return { ok: true, identity, waited };
  } catch (error) {
    return { ok: false, error };
  } finally {
    if (result.identity) {
      try {
        await unlinkWithAsyncRetry(draft, () => matchesExclusiveFile(draft, result.identity));
      } catch {
        // A private draft never blocks subsequent attempts.
      }
    }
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
  const deadline = performance.now() + waitMs;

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
      if (performance.now() >= deadline) break;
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
      if (attempt.ok === true) {
        waited ||= attempt.waited;
        acquired = true;
        break;
      }
      const err = attempt.error;
      if (err?.code !== 'EEXIST') {
        if (IS_WIN && RETRYABLE_WIN_CODES.has(err?.code || '') && transientWinErrors < CACHE_WIPE_LOCK_WIN_TRANSIENT_LIMIT) {
          transientWinErrors++;
          const remaining = deadline - performance.now();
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
          (await trySerializedStaleLockRecoveryAsync(lockPath, recoverPath, coordKey, readSmallRecord, isPidAlive))
        ) {
          waited = true;
          recoveries++;
          continue;
        }
      } catch {
        /* Lockfile may vanish between EEXIST and lstatSync; retry acquisition. */
      }
      const remaining = deadline - performance.now();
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

    // The lock and no-sync policy last until settlement. Only the synchronous part of fn
    // can reuse the active parent without another verification.
    const res = runWithoutSyncWindowsCoordParent(() => withLockedCoordParent(coordDir, () => fn()));
    return res && typeof /** @type {any} */ (res).then === 'function' ? await res : res;
  } finally {
    if (acquired) {
      try {
        await unlinkWithAsyncRetry(lockPath, () => readSmallRecord(lockPath)?.raw === lockPayload);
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
