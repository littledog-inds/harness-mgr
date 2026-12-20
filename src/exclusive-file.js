// Exclusive lock and staging files share the same descriptor and cleanup rules (#1332).
import fs from 'node:fs';
import crypto from 'node:crypto';
import { isHardLinkUnavailable, publishNoReplace } from './publish-no-replace.js';
import { OWNER_SCOPE, retryWinTransient, sleepSyncMs } from './file-lock.js';

/** @typedef {{ dev: bigint, ino: bigint, birthtimeNs: bigint, ctimeNs: bigint, publishedRecord?: string }} FileIdentity */

/**
 * Capture the identity after even a partial write (exFAT can assign the inode on first write).
 * A failed close may already have released the descriptor. Never retry it.
 * @feature config-writes
 * @boundary Creates an exclusive file with mode 0600 by default, records its identity and closes the descriptor once.
 *
 * @param {string} file
 * @param {(fd: number) => void} write
 * @param {typeof fs} [fsOps]
 * @param {number} [mode]
 * @returns {{ok: true, identity: FileIdentity} | {ok: false, opened: boolean, identity: FileIdentity | null, error: Error & {code?: string}}}
 */
export function writeExclusiveFile(file, write, fsOps = fs, mode = 0o600) {
  const flags = (fsOps.constants?.O_CREAT ?? fs.constants.O_CREAT) |
    (fsOps.constants?.O_EXCL ?? fs.constants.O_EXCL) |
    (fsOps.constants?.O_WRONLY ?? fs.constants.O_WRONLY);
  let fd = null;
  let identity = null;
  let failure = null;
  try {
    fd = fsOps.openSync(file, flags, mode);
  } catch (error) {
    return { ok: false, opened: false, identity, error };
  }
  try {
    write(fd);
  } catch (error) {
    failure = { error };
  }
  // Retry a transient stat error while the descriptor still pins the file. Never
  // infer ownership from the path alone if both attempts fail.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      identity = fsOps.fstatSync(fd, { bigint: true });
      break;
    } catch (error) {
      if (attempt === 1) failure ??= { error };
    }
  }
  const closing = fd;
  fd = null;
  try {
    fsOps.closeSync(closing);
  } catch (error) {
    failure ??= { error };
  }
  if (failure) return { ok: false, opened: true, identity, error: failure.error };
  return { ok: true, identity };
}

/**
 * Check the directory entry without following a replacement symlink. Repeat this check
 * inside each retry, since a different writer can take the name during a Windows backoff.
 * @param {string} file
 * @param {FileIdentity} identity
 * @param {typeof fs} [fsOps]
 */
function matchesEntry(file, identity, fsOps = fs) {
  const entry = fsOps.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!entry?.isFile() || identity.ino === 0n || entry.dev !== identity.dev || entry.ino !== identity.ino) return false;
  // On volumes without birth time Node can report ctime instead. Publishing a
  // hard link changes ctime on both names, but leaves the device and inode intact.
  return entry.birthtimeNs === identity.birthtimeNs ||
    ((entry.nlink > 1n || identity.publishedRecord !== undefined) && identity.birthtimeNs === identity.ctimeNs && entry.birthtimeNs === entry.ctimeNs);
}

/**
 * A published guard can outlive its draft link. Require its nonce too, since
 * an inode can be reused on a filesystem that substitutes ctime for birth time.
 * @param {string} file
 * @param {FileIdentity} identity
 * @param {typeof fs} [fsOps]
 */
export function matchesExclusiveFile(file, identity, fsOps = fs) {
  if (identity.publishedRecord === undefined) return matchesEntry(file, identity, fsOps);
  for (let attempt = 0; ; attempt++) {
    try {
      return matchesEntry(file, identity, fsOps) && matchesOwnerRecord(file, identity.publishedRecord, identity);
    } catch (err) {
      if (attempt || err?.code !== 'EIO') throw err;
    }
  }
}

// Keep proof of failed publication cleanup for the next attempt in this
// process. Never carry a deletion decision across a retry: recheck the nonce.
const pendingCleanup = new Map();

/** @param {string} file @param {FileIdentity} identity */
export function deferOwnedCleanup(file, identity) {
  if (identity.publishedRecord) pendingCleanup.set(file, { dev: identity.dev, identity });
}

/** @param {string} file */
function retryPendingCleanup(file) {
  const pending = pendingCleanup.get(file);
  if (!pending) return;
  try {
    const entry = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (entry?.isFile() && entry.dev === pending.dev) {
      const identity = pending.identity ?? { ...entry, publishedRecord: pending.record };
      if (matchesExclusiveFile(file, identity)) fs.unlinkSync(file);
    }
    pendingCleanup.delete(file);
  } catch (err) {
    if (err?.code === 'ENOENT') pendingCleanup.delete(file);
    // Keep the proof on I/O failure. Exclusive publication still refuses a busy path.
  }
}

/**
 * @param {string} file
 * @param {FileIdentity} identity
 * @param {boolean} [retain] Never retain a dead owner's cleanup beyond our claim.
 * @feature config-writes
 * @boundary Checks the file type, device, inode and creation time before each unlink attempt.
 */
export function removeOwnedFile(file, identity, retain = true) {
  try {
    retryWinTransient(() => {
      if (matchesExclusiveFile(file, identity)) fs.unlinkSync(file);
    }, process.platform === 'win32' || identity.publishedRecord !== undefined);
  } catch {
    if (retain) deferOwnedCleanup(file, identity);
    // Cleanup is best-effort. Preserve the original write or close error.
  }
}

/** @param {string} file */
function openOwnerRecord(file) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) |
    (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOCTTY || 0);
  // No O_CREAT. Keep the owner-only mode explicit for CodeQL on temporary paths.
  return fs.openSync(file, flags, 0o600);
}

/** @param {number} fd @param {Buffer} bytes */
function readOwnerRecord(fd, bytes) {
  let offset = 0;
  while (offset < bytes.length) {
    const n = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
    if (n === 0) break;
    offset += n;
  }
  return offset;
}

/**
 * If descriptor metadata is unavailable, accept only the exact, unique owner
 * record from this attempt. Bound the read and reject non-files and symlinks.
 * @param {string} file
 * @param {string} record
 * @param {FileIdentity} entry
 */
function matchesOwnerRecord(file, record, entry) {
  const fd = openOwnerRecord(file);
  try {
    if (!matchesEntry(file, entry)) return false;
    const expected = Buffer.from(record);
    const bytes = Buffer.alloc(expected.length + 1);
    const offset = readOwnerRecord(fd, bytes);
    return offset === expected.length && expected.every((byte, index) => bytes[index] === byte) && matchesEntry(file, entry);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * @param {string} file
 * @param {string} record
 * @param {(fd: number) => void} [write]
 */
export function writeExclusiveRecord(file, record, write = fd => fs.writeFileSync(fd, record, 'utf8')) {
  const result = writeExclusiveFile(file, write);
  if (result.ok === false && result.opened && !result.identity) {
    try {
      const size = Buffer.byteLength(record);
      const entry = fs.lstatSync(file, { bigint: true });
      if (entry.isFile() && size > 0 && size <= 4096 && entry.size === BigInt(size) &&
          matchesOwnerRecord(file, record, entry)) result.identity = entry;
    } catch {
      // Without either form of ownership proof, leave the entry untouched.
    }
  }
  return result;
}

/**
 * @param {string} file
 * @param {string} record
 * @param {(fd: number) => void} [write]
 */
export function writeExclusiveLock(file, record, write) {
  const result = writeExclusiveRecord(file, record, write);
  if (result.ok === false && result.identity) removeOwnedFile(file, result.identity);
  return result;
}

/**
 * Keep incomplete writes off shared names, even if descriptor metadata fails.
 * @param {string} file
 * @param {string} record
 */
export function prepareLockDraft(file, record) {
  retryPendingCleanup(file);
  const draft = `${file}.init.${crypto.randomUUID()}`;
  const result = writeExclusiveRecord(draft, record);
  return { draft, result };
}

/**
 * FAT can assign a new file ID on rename. A helper may also time out after
 * the move. Require the draft to be gone and bind the destination to its nonce.
 * @param {string} draft
 * @param {string} file
 * @param {string} record
 * @param {FileIdentity} identity
 * @param {boolean} [allowLink] Async publication may succeed via a link on its second attempt.
 * @returns {Generator<number, FileIdentity | null, void>} Delays for the sync or async caller.
 */
export function* movedLockIdentity(draft, file, record, identity, allowLink = false) {
  let moved;
  // Verification and cleanup each get a separate bounded backoff. Retain the
  // first destination identity and recheck it and the nonce on every retry.
  for (const cleanup of [false, true]) {
    for (const delay of [0, 10, 25, 50, 100]) {
      if (delay) yield delay;
      try {
        const linked = fs.lstatSync(draft, { throwIfNoEntry: false });
        if (linked && !allowLink) return null;
        if (!moved) {
          const dest = fs.lstatSync(file, { bigint: true });
          if (!dest.isFile() || dest.dev !== identity.dev || (linked && dest.ino !== identity.ino)) return null;
          moved = { ...dest, publishedRecord: record };
        }
        if (!matchesExclusiveFile(file, moved)) return null;
        if (!cleanup) return moved;
        fs.unlinkSync(file);
        return null;
      } catch (err) {
        if (err?.code === 'ENOENT') return null;
        if (!['EIO', 'EPERM', 'EACCES', 'EBUSY', 'EMFILE', 'ENFILE'].includes(err?.code)) break;
      }
    }
  }
  pendingCleanup.set(file, { dev: identity.dev, identity: moved, record });
  return null;
}

/**
 * @param {string} draft
 * @param {string} file
 * @param {string} record
 * @param {FileIdentity} identity
 */
export function publishLockDraft(draft, file, record, identity) {
  retryPendingCleanup(file);
  if (!matchesExclusiveFile(draft, identity)) throw new Error('Lock draft changed before publication');
  try {
    fs.linkSync(draft, file);
  } catch (error) {
    if (!isHardLinkUnavailable(error?.code)) throw error;
    let failure;
    try {
      publishNoReplace(draft, file);
    } catch (moveError) {
      failure = moveError;
    }
    const checks = movedLockIdentity(draft, file, record, identity);
    let step = checks.next();
    while (step.done === false) {
      sleepSyncMs(step.value);
      step = checks.next();
    }
    if (!step.value) throw failure || new Error('Cannot verify published lock');
    return step.value;
  }
  return { ...identity, publishedRecord: record };
}

/**
 * Publish a complete record without replacing a peer.
 * @param {string} file
 * @param {string} record
 */
export function publishLockRecord(file, record) {
  const { draft, result } = prepareLockDraft(file, record);
  try {
    if (result.ok === false) throw result.error;
    return publishLockDraft(draft, file, record, result.identity);
  } finally {
    if (result.identity) removeOwnedFile(draft, result.identity);
  }
}

/** @typedef {{file: string, identity: FileIdentity}} OwnedGuard */

/** @param {string} file @returns {FileIdentity | null} */
function deadGuard(file) {
  const fd = openOwnerRecord(file);
  try {
    const entry = fs.fstatSync(fd, { bigint: true });
    if (!entry.isFile() || entry.size > 256n || !matchesEntry(file, entry)) return null;
    const buf = Buffer.alloc(257);
    const length = readOwnerRecord(fd, buf);
    if (BigInt(length) !== entry.size) return null;
    const publishedRecord = buf.toString('utf8', 0, length);
    const owner = JSON.parse(publishedRecord);
    if (owner?.scope !== OWNER_SCOPE || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 ||
        typeof owner.nonce !== 'string' || !owner.nonce) return null;
    try {
      process.kill(owner.pid, 0);
    } catch (err) {
      if (err?.code === 'ESRCH') return { ...entry, publishedRecord };
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * As in file-lock.js, only the claimant of the next generation may retire
 * a dead guard. Revalidate the chain after claiming it: another writer may
 * have completed recovery between our stale read and exclusive publication.
 * @param {string} base
 */
export function* recoveryCandidates(base) {
  /** @type {OwnedGuard[]} */
  const abandoned = [];
  const record = JSON.stringify({ pid: process.pid, scope: OWNER_SCOPE, nonce: crypto.randomUUID() });
  for (let n = 0; n < 8; n++) {
    const file = n ? `${base}.reclaim${n}` : base;
    yield { file, record, abandoned };
    const identity = deadGuard(file);
    if (!identity) return;
    abandoned.push({ file, identity });
  }
}

/** @param {OwnedGuard[]} guards */
export function ownsGuardChain(guards) {
  return guards.every(({ file, identity }) => matchesExclusiveFile(file, identity));
}

/** @param {string} base @returns {OwnedGuard[] | null} */
export function claimRecoveryGuard(base) {
  try {
    for (const { file, record, abandoned } of recoveryCandidates(base)) {
      try {
        const identity = publishLockRecord(file, record);
        return [...abandoned, { file, identity }];
      } catch (err) {
        if (err?.code !== 'EEXIST') return null;
      }
    }
  } catch {
    // A live, unreadable or invalid guard cannot be reclaimed.
  }
  return null;
}

/**
 * A peer may have claimed an intermediate generation before we published
 * the last guard. In that case the base still protects the peer's recovery.
 * @param {OwnedGuard[]} guards
 */
export function guardsToRelease(guards) {
  if (guards.length < 2) return guards;
  try {
    if (ownsGuardChain(guards)) return guards;
  } catch {
    // Without proof of the full chain, release only our own claim.
  }
  return guards.slice(-1);
}

/** @param {OwnedGuard[]} guards */
export function releaseRecoveryGuard(guards) {
  for (const guard of guardsToRelease(guards)) {
    removeOwnedFile(guard.file, guard.identity, guard === guards.at(-1));
  }
}
