// Cross-process O_EXCL writer lock shared by the activity log and config writes (#255, #495).

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { isHardLinkUnavailable, linkOrMoveNoReplaceAsync, publishNoReplace } from './publish-no-replace.js';

const IS_WIN = process.platform === 'win32';

const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 3_000;
// Worker threads share a PID but have separate event loops and module instances.
const localWriterTokens = new Set();
// Backoff stays short: a waiter that sleeps long keeps losing the lock to a writer in a tight loop.
const LOCK_MAX_DELAY_MS = 32;
// Windows reports these for a file that is being deleted, renamed over, or briefly held by a scanner.
const WIN_TRANSIENT_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const WIN_IO_RETRY_DELAYS_MS = [5, 10, 20, 40, 80, 160];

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
    const end = performance.now() + Math.trunc(ms);
    while (performance.now() < end) {
      // bounded short wait
    }
  }
}

function readPidNamespace() {
  try {
    return fs.readlinkSync('/proc/self/ns/pid');
  } catch {
    return '';
  }
}

// A pid only means something on the host and in the PID namespace that issued it.
export const OWNER_SCOPE = `ns-${crypto.createHash('sha256').update(`${os.hostname()} ${readPidNamespace()}`).digest('hex').slice(0, 12)}`;

// Run one filesystem step, retrying transient Windows contention errors. Other platforms run it once.
export function retryWinTransient(step, isWin) {
  for (let attempt = 0; ; attempt++) {
    try {
      return step();
    } catch (err) {
      if (!isWin || !WIN_TRANSIENT_CODES.has(err?.code) || attempt >= WIN_IO_RETRY_DELAYS_MS.length) throw err;
      sleepSyncMs(WIN_IO_RETRY_DELAYS_MS[attempt]);
    }
  }
}

function isOwnerAlive(token) {
  const pid = Number.parseInt(token, 10);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * Own an open descriptor. Call close() before publication to report write errors.
 * Disposal during rollback must not mask the original error or retry a reused fd.
 * @param {number} fd
 * @param {{closeSync: (fd: number) => void}} [fsOps]
 */
export function ownFd(fd, fsOps = fs) {
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    fsOps.closeSync(fd);
  }
  return {
    fd,
    close,
    [Symbol.dispose]() {
      try { close(); } catch { /* best-effort teardown */ }
    },
  };
}

// Read only an ordinary directory entry. Never follow a replaced lock on Windows,
// where O_NOFOLLOW is unavailable, or block on a FIFO during release.
function readLockRecord(lockPath) {
  const C = fs.constants;
  const flags = C.O_RDONLY | (C.O_NOFOLLOW ?? 0) | (C.O_NONBLOCK ?? 0);
  // Match fs-safe for locks under os.tmpdir(). Without O_CREAT the mode is unused.
  using handle = ownFd(fs.openSync(lockPath, flags, 0o600));
  const { fd } = handle;
  const st = fs.fstatSync(fd, { bigint: true });
  if (!st.isFile() || st.size > 256n) return null;
  const sameEntry = () => {
    const entry = fs.lstatSync(lockPath, { bigint: true });
    return entry.isFile() && entry.dev === st.dev && entry.ino === st.ino;
  };
  if (!C.O_NOFOLLOW && !sameEntry()) return null;
  const bytes = Buffer.alloc(257);
  const length = fs.readSync(fd, bytes, 0, bytes.length, 0);
  if (BigInt(length) !== st.size) return null;
  if (!sameEntry()) return null;
  handle.close();
  return { token: bytes.toString('utf8', 0, length), ino: st.ino, dev: st.dev, mtimeMs: Number(st.mtimeMs) };
}

// A lock is stale when the process that wrote its token is gone, or (pid unknown or reused) when it is old.
// Age, identity, and token are read from ONE descriptor, so they always describe the same lock file.
// Returns `{ token, ino }` for a stale lock, or `null` while the lock is live.
function readStaleLock(lockPath, { requireDeadOwner = false } = {}, record = readLockRecord(lockPath)) {
  if (!record) return null;
  const { token } = record;
  // Strict locks can only be reclaimed after this scope's owner exits.
  if (requireDeadOwner && !(Number.parseInt(token, 10) > 0 && token.split('.')[2] === OWNER_SCOPE)) return null;
  if (Date.now() - record.mtimeMs > LOCK_STALE_MS && !(requireDeadOwner && isOwnerAlive(token))) return record;
  const ownerPid = Number.parseInt(token, 10);
  if (!Number.isInteger(ownerPid) || ownerPid <= 0 || ownerPid === process.pid) return null;
  try {
    process.kill(ownerPid, 0);
    return null;
  } catch (err) {
    if (err?.code !== 'ESRCH') return null;
    const current = fs.lstatSync(lockPath, { bigint: true });
    return current.ino === record.ino && current.dev === record.dev ? record : null;
  }
}

/**
 * Read-only lock inspection: returns `'absent'` if the lock path does not exist, `'stale'` if an
 * existing lock can be reclaimed under the given policy, `'live'` if another writer (or non-reclaimable
 * foreign file) holds it, or `'invalid'` if the entry is a symlink or non-regular file. Never modifies disk.
 *
 * @param {string} lockPath
 * @param {{ requireDeadOwner?: boolean }} [opts]
 * @returns {'absent' | 'stale' | 'live' | 'invalid'}
 */
export function inspectWriterLock(lockPath, { requireDeadOwner = false } = {}) {
  try {
    const lst = fs.lstatSync(lockPath);
    if (lst.isSymbolicLink() || !lst.isFile()) return 'invalid';
  } catch (err) {
    if (/** @type {any} */ (err)?.code === 'ENOENT') return 'absent';
    return 'live';
  }
  try {
    return readStaleLock(lockPath, { requireDeadOwner }) ? 'stale' : 'live';
  } catch (err) {
    if (/** @type {any} */ (err)?.code === 'ENOENT') return 'absent';
    if (/** @type {any} */ (err)?.code === 'ELOOP') return 'invalid';
    return 'live';
  }
}

// Move a stale lock aside and delete it. If another taker replaced it first, the file moved aside is that
// taker's LIVE lock: link it back and report failure so the caller keeps waiting. Takeover after a crash is
// best effort: in the few syscalls between the move and the link-back a third writer can still slip in.
function removeStaleLock(lockPath, stale, ownToken) {
  const aside = `${lockPath}.${ownToken}.stale`;
  fs.renameSync(lockPath, aside);
  let isSameLock = false;
  try {
    const moved = readLockRecord(aside);
    isSameLock = moved?.ino === stale.ino && moved?.token === stale.token;
  } catch {} // An unreadable record counts as another taker's lock and is linked back below.
  if (!isSameLock) {
    try {
      fs.linkSync(aside, lockPath);
    } catch {
      // Could not restore it (a newer lock exists): keep the moved file rather than delete a live lock.
      return false;
    }
  }
  try {
    fs.unlinkSync(aside);
  } catch {} // The aside name is unique to this taker; a leftover never blocks the lock path.
  return isSameLock;
}

function sameDraft(entry, opened) {
  return entry?.isFile() && opened && entry.dev === opened.dev && entry.ino === opened.ino;
}

function createOwnerToken(tag = '') {
  return `${process.pid}.${tag}${crypto.randomBytes(8).toString('hex')}.${OWNER_SCOPE}`;
}

// A strict lock publishes the completed owner record with one no-replace operation. A reader
// must never see an ownerless strict lock, even if the process dies during publication.
function createLock(lockPath, token, atomic) {
  if (atomic) {
    const draft = `${lockPath}.${token}.tmp`;
    let opened;
    try {
      const fd = fs.openSync(draft, 'wx', 0o600);
      using handle = ownFd(fd);
      try {
        fs.writeFileSync(fd, token);
      } finally {
        // exFAT assigns the final inode when the first bytes allocate a cluster.
        try { opened = fs.fstatSync(fd, { bigint: true }); } catch {} // Without an identity the draft is left, never a foreign file removed.
      }
      handle.close();
      try {
        fs.linkSync(draft, lockPath);
      } catch (err) {
        if (!isHardLinkUnavailable(err?.code)) throw err;
        // A no-replace move cannot publish over an existing name. Avoid a synchronous helper while busy.
        if (fs.lstatSync(lockPath, { throwIfNoEntry: false })) {
          throw Object.assign(new Error('Lock already exists'), { code: 'EEXIST' });
        }
        publishNoReplace(draft, lockPath);
      }
    } finally {
      try {
        if (sameDraft(fs.lstatSync(draft, { bigint: true, throwIfNoEntry: false }), opened)) fs.unlinkSync(draft);
      } catch {} // Every lock and guard attempt passes a fresh random token, so a leftover draft never blocks later opens.
    }
    return;
  }
  const C = fs.constants;
  const fd = fs.openSync(lockPath, C.O_CREAT | C.O_EXCL | C.O_WRONLY, 0o600);
  using handle = ownFd(fd);
  try {
    fs.writeSync(fd, token);
  } catch (err) {
    fs.rmSync(lockPath, { force: true });
    throw err;
  }
  handle.close();
}

// Claim the right to recover `lockPath`. A guard whose owner died is never removed by a rival (two could
// then delete each other's); the next generation is claimed instead. Returns the guards to clean up.
function* recoveryGuards(lockPath) {
  const guards = [];
  for (let generation = 0; generation < 8; generation++) {
    const guard = `${lockPath}.recover${generation || ''}`;
    guards.push(guard);
    yield { guard, guards };
  }
}

function claimRecoveryGuard(lockPath) {
  for (const { guard, guards } of recoveryGuards(lockPath)) {
    try {
      createLock(guard, createOwnerToken('guard-'), true);
      return guards;
    } catch (err) {
      if (err?.code !== 'EEXIST' || !readStaleLock(guard, { requireDeadOwner: true })) return null;
    }
  }
  return null;
}

// For locks that must never be shared: only the holder of the recovery guard may delete a stale lock, and
// it re-checks first, so a live lock is never moved.
function reclaimWithGuards(lockPath, guards) {
  if (!guards) return false;
  try {
    if (!readStaleLock(lockPath, { requireDeadOwner: true })) return false;
    fs.unlinkSync(lockPath);
    return true;
  } finally {
    for (const guard of guards) fs.rmSync(guard, { force: true });
  }
}

/**
 * Take a cross-process writer lock (for `activity.jsonl` and `config.json`; created with O_CREAT|O_EXCL so a planted
 * symlink is never followed). Writers hold it across read → append/rotate, so a rotation cannot discard
 * a record that another hm process (for example a TUI beside a CLI command) appends meanwhile.
 * The lock file carries an owner token: a holder only ever removes its own lock, and a stale lock left
 * by a crashed process is moved aside and verified before deletion, so a taker that loses the race
 * restores the winner's live lock instead of deleting it.
 * Returns a release function, or `null` when a live process keeps the lock busy for the whole wait budget
 * (3 s by default): the caller then does a best-effort plain append without rotating, rather than block or
 * fail the command.
 *
 * @param {string} lockPath
 * @param {{ waitMs?: number, isWin?: boolean, requireDeadOwner?: boolean, throwOnError?: boolean }} [opts] `requireDeadOwner`: never
 *   take over from a live process, however old its lock is
 * @returns {((() => void) & Disposable) | null}
 * @feature config-writes
 * @boundary Creates, removes, and takes over stale lock files beside activity.jsonl and config.json with O_CREAT|O_EXCL, deleting only a lock it owns or has verified as abandoned.
 */
export function acquireWriterLock(lockPath, { waitMs = LOCK_WAIT_MS, isWin = IS_WIN, requireDeadOwner = false, throwOnError = false } = {}) {
  const token = createOwnerToken();
  // Monotonic clock and a finite budget: a clock change or a NaN must not make the wait unbounded.
  const deadline = performance.now() + (Number.isFinite(waitMs) ? waitMs : LOCK_WAIT_MS);
  for (let attempt = 0; ; attempt++) {
    try {
      createLock(lockPath, token, requireDeadOwner);
      localWriterTokens.add(token);
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        try {
          retryWinTransient(() => {
            if (readLockRecord(lockPath)?.token === token) fs.unlinkSync(lockPath);
          }, isWin);
        } catch {
          // A lock that cannot be removed is reclaimed once this owner has exited.
        } finally {
          localWriterTokens.delete(token);
        }
      };
      return Object.assign(release, { [Symbol.dispose]: release });
    } catch (err) {
      if (err?.code !== 'EEXIST' && !(isWin && WIN_TRANSIENT_CODES.has(err?.code))) {
        // A strict caller must not mistake a full or read-only disk for a busy lock.
        if (requireDeadOwner || throwOnError) throw err;
        return null;
      }
      try {
        const record = readLockRecord(lockPath);
        // Only this event loop is unable to release a lock while it waits synchronously.
        if (record && localWriterTokens.has(record.token)) return null;
        const stale = readStaleLock(lockPath, { requireDeadOwner }, record);
        if (stale && (requireDeadOwner ? reclaimWithGuards(lockPath, claimRecoveryGuard(lockPath)) : removeStaleLock(lockPath, stale, token))) continue;
      } catch {} // A lock that cannot be read or reclaimed is treated as busy until the deadline.
      const remaining = deadline - performance.now();
      if (remaining <= 0) return null;
      // Jitter keeps several waiters from retrying in step.
      const delay = Math.min(LOCK_MAX_DELAY_MS, 2 ** attempt);
      sleepSyncMs(Math.min(remaining, Math.ceil(delay * (0.5 + Math.random()))));
    }
  }
}

// Publish the full owner record before any competing process can observe this strict lock.
async function createStrictLockAsync(lockPath, token) {
  const draft = `${lockPath}.${token}.tmp`;
  const handle = await fs.promises.open(draft, 'wx', 0o600);
  let opened;
  try {
    try {
      await handle.writeFile(token);
    } finally {
      try { opened = await handle.stat({ bigint: true }); } catch {} // Without an identity the draft is left, never a foreign file removed.
      await handle.close();
    }
    await linkOrMoveNoReplaceAsync(draft, lockPath);
  } finally {
    try {
      if (sameDraft(await fs.promises.lstat(draft, { bigint: true }), opened)) await fs.promises.unlink(draft);
    } catch {} // Every lock and guard attempt passes a fresh random token, so a leftover draft never blocks later opens.
  }
}

async function reclaimStrictLockAsync(lockPath) {
  if (!readStaleLock(lockPath, { requireDeadOwner: true })) return false;
  for (const { guard, guards } of recoveryGuards(lockPath)) {
    try {
      await createStrictLockAsync(guard, createOwnerToken('guard-'));
    } catch (err) {
      if (err?.code !== 'EEXIST' || !readStaleLock(guard, { requireDeadOwner: true })) return false;
      continue;
    }
    return reclaimWithGuards(lockPath, guards);
  }
  return false;
}

/** Try a strict lock without blocking the event loop on native publication or Windows backoff. */
export async function tryStrictWriterLockAsync(lockPath) {
  const token = createOwnerToken();
  // The lock may already be visible while the publisher awaits draft cleanup.
  localWriterTokens.add(token);
  let acquired = false;
  try {
    do {
      try {
        await createStrictLockAsync(lockPath, token);
        acquired = true;
      } catch (err) {
        if (err?.code !== 'EEXIST' && !(IS_WIN && WIN_TRANSIENT_CODES.has(err?.code))) throw err;
        if (!await reclaimStrictLockAsync(lockPath).catch(() => false)) return null;
      }
    } while (!acquired);
  } finally {
    if (!acquired) localWriterTokens.delete(token);
  }
  return async () => {
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          if (readLockRecord(lockPath)?.token === token) fs.unlinkSync(lockPath);
          return;
        } catch (err) {
          if (!IS_WIN || !WIN_TRANSIENT_CODES.has(err?.code) || attempt >= WIN_IO_RETRY_DELAYS_MS.length) return;
          await new Promise(resolve => setTimeout(resolve, WIN_IO_RETRY_DELAYS_MS[attempt]));
        }
      }
    } finally {
      localWriterTokens.delete(token);
    }
  };
}
