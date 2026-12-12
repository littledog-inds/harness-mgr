// Cross-process O_EXCL writer lock shared by the activity log and config writes (#255, #495).

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { IS_WIN } from './platform.js';
import { sleepSyncMs } from './fs-safe.js';

const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 3_000;
// Backoff stays short: a waiter that sleeps long keeps losing the lock to a writer in a tight loop.
const LOCK_MAX_DELAY_MS = 32;
// Windows reports these for a file that is being deleted, renamed over, or briefly held by a scanner.
const WIN_TRANSIENT_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const WIN_IO_RETRY_DELAYS_MS = [5, 10, 20, 40, 80, 160];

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

// A lock is stale when the process that wrote its token is gone, or (pid unknown or reused) when it is old.
// Age, identity, and token are read from ONE descriptor, so they always describe the same lock file.
// Returns `{ token, ino }` for a stale lock, or `null` while the lock is live.
function readStaleLock(lockPath, { requireDeadOwner = false } = {}) {
  const C = fs.constants;
  // O_NONBLOCK: a FIFO planted at the lock path must not block the open past the wait deadline.
  const fd = fs.openSync(lockPath, C.O_RDONLY | (C.O_NOFOLLOW ?? 0) | (C.O_NONBLOCK ?? 0));
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 256) return null;
    const token = fs.readFileSync(fd, 'utf8');
    const stale = { token, ino: st.ino };
    // Strict locks are published with their owner already in them; without one, nothing proves it is gone.
    // Likewise one from another host, container, or tool: only this scope's pids can be checked.
    if (requireDeadOwner && !(Number.parseInt(token, 10) > 0 && token.split('.')[2] === OWNER_SCOPE)) return null;
    if (Date.now() - st.mtimeMs > LOCK_STALE_MS && !(requireDeadOwner && isOwnerAlive(token))) return stale;
    const ownerPid = Number.parseInt(token, 10);
    if (!Number.isInteger(ownerPid) || ownerPid <= 0 || ownerPid === process.pid) return null;
    try {
      process.kill(ownerPid, 0);
      return null;
    } catch (err) {
      // The owner may have released and exited after the token was read; the path then holds no lock, or
      // another writer's. A dead owner cannot release any more, so an unchanged file is truly abandoned.
      if (err?.code !== 'ESRCH') return null;
      // lstat never follows or opens the path; a missing path throws and the caller keeps waiting.
      // BigInt ids: 64-bit file ids rounded to a Number can collide.
      const held = fs.fstatSync(fd, { bigint: true });
      const current = fs.lstatSync(lockPath, { bigint: true });
      return current.ino === held.ino && current.dev === held.dev ? stale : null;
    }
  } finally {
    fs.closeSync(fd);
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
    // One descriptor for identity and token: no check-then-read window on the moved file.
    const C = fs.constants;
    const fd = fs.openSync(aside, C.O_RDONLY | (C.O_NOFOLLOW ?? 0) | (C.O_NONBLOCK ?? 0));
    try {
      isSameLock = fs.fstatSync(fd).ino === stale.ino && fs.readFileSync(fd, 'utf8') === stale.token;
    } finally {
      fs.closeSync(fd);
    }
  } catch {}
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
  } catch {}
  return isSameLock;
}

// Filesystems without hard links report one of these.
const NO_HARDLINK_CODES = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EINVAL']);

// Create `lockPath` exclusively with `token` in it. `atomic` links a finished file into place, so no
// reader ever sees the lock without its owner.
function createLock(lockPath, token, atomic) {
  if (atomic) {
    const draft = `${lockPath}.${token}.tmp`;
    fs.writeFileSync(draft, token, { flag: 'wx', mode: 0o600 });
    try {
      fs.linkSync(draft, lockPath);
      return;
    } catch (err) {
      if (!NO_HARDLINK_CODES.has(err?.code)) throw err;
    } finally {
      // Best effort: the lock is already published, so a leftover draft must not disown it.
      try {
        fs.rmSync(draft, { force: true });
      } catch {}
    }
  }
  const C = fs.constants;
  const fd = fs.openSync(lockPath, C.O_CREAT | C.O_EXCL | C.O_WRONLY, 0o600);
  try {
    fs.writeSync(fd, token);
  } catch (err) {
    fs.rmSync(lockPath, { force: true });
    throw err;
  } finally {
    fs.closeSync(fd);
  }
}

// Claim the right to recover `lockPath`. A guard whose owner died is never removed by a rival (two could
// then delete each other's); the next generation is claimed instead. Returns the guards to clean up.
function claimRecoveryGuard(lockPath) {
  const guards = [];
  for (let generation = 0; generation < 8; generation++) {
    const guard = `${lockPath}.recover${generation || ''}`;
    guards.push(guard);
    try {
      createLock(guard, `${process.pid}.guard.${OWNER_SCOPE}`, true);
      return guards;
    } catch (err) {
      if (err?.code !== 'EEXIST' || !readStaleLock(guard, { requireDeadOwner: true })) return null;
    }
  }
  return null;
}

// For locks that must never be shared: only the holder of the recovery guard may delete a stale lock, and
// it re-checks first, so a live lock is never moved.
function recoverExclusively(lockPath) {
  const guards = claimRecoveryGuard(lockPath);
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
 * @returns {(() => void) | null}
 * @feature config-writes
 * @boundary Creates, removes, and takes over stale lock files beside activity.jsonl and config.json with O_CREAT|O_EXCL, deleting only a lock it owns or has verified as abandoned.
 */
export function acquireWriterLock(lockPath, { waitMs = LOCK_WAIT_MS, isWin = IS_WIN, requireDeadOwner = false, throwOnError = false } = {}) {
  const token = `${process.pid}.${crypto.randomBytes(8).toString('hex')}.${OWNER_SCOPE}`;
  // Monotonic clock and a finite budget: a clock change or a NaN must not make the wait unbounded.
  const deadline = performance.now() + (Number.isFinite(waitMs) ? waitMs : LOCK_WAIT_MS);
  for (let attempt = 0; ; attempt++) {
    try {
      createLock(lockPath, token, requireDeadOwner);
      return () => {
        try {
          retryWinTransient(() => {
            if (fs.readFileSync(lockPath, 'utf8') === token) fs.unlinkSync(lockPath);
          }, isWin);
        } catch {}
      };
    } catch (err) {
      if (err?.code !== 'EEXIST' && !(isWin && WIN_TRANSIENT_CODES.has(err?.code))) {
        // A strict caller must not mistake a full or read-only disk for a busy lock.
        if (requireDeadOwner || throwOnError) throw err;
        return null;
      }
      try {
        const stale = readStaleLock(lockPath, { requireDeadOwner });
        if (stale && (requireDeadOwner ? recoverExclusively(lockPath) : removeStaleLock(lockPath, stale, token))) continue;
      } catch {}
      const remaining = deadline - performance.now();
      if (remaining <= 0) return null;
      // Jitter keeps several waiters from retrying in step.
      const delay = Math.min(LOCK_MAX_DELAY_MS, 2 ** attempt);
      sleepSyncMs(Math.min(remaining, Math.ceil(delay * (0.5 + Math.random()))));
    }
  }
}
