// Exclusive lock and staging files share the same descriptor and cleanup rules (#1332).
import fs from 'node:fs';
import crypto from 'node:crypto';
import { isHardLinkUnavailable, publishNoReplace } from './publish-no-replace.js';
import { retryWinTransient } from './file-lock.js';

/** @typedef {{ dev: bigint, ino: bigint, birthtimeNs: bigint, ctimeNs: bigint }} FileIdentity */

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
export function matchesExclusiveFile(file, identity, fsOps = fs) {
  const entry = fsOps.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!entry?.isFile() || identity.ino === 0n || entry.dev !== identity.dev || entry.ino !== identity.ino) return false;
  // On volumes without birth time Node can report ctime instead. Publishing a
  // hard link changes ctime on both names, but leaves the device and inode intact.
  return entry.birthtimeNs === identity.birthtimeNs ||
    (entry.nlink > 1n && identity.birthtimeNs === identity.ctimeNs && entry.birthtimeNs === entry.ctimeNs);
}

/**
 * @param {string} file
 * @param {FileIdentity} identity
 * @feature config-writes
 * @boundary Checks the file type, device, inode and creation time before each unlink attempt.
 */
export function removeOwnedFile(file, identity) {
  try {
    retryWinTransient(() => {
      if (matchesExclusiveFile(file, identity)) fs.unlinkSync(file);
    }, process.platform === 'win32');
  } catch {
    // Cleanup is best-effort. Preserve the original write or close error.
  }
}

/**
 * If descriptor metadata is unavailable, accept only the exact, unique owner
 * record from this attempt. Bound the read and reject non-files and symlinks.
 * @param {string} file
 * @param {string} record
 * @param {FileIdentity} entry
 */
function matchesOwnerRecord(file, record, entry) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) |
    (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOCTTY || 0);
  const fd = fs.openSync(file, flags);
  try {
    if (!matchesExclusiveFile(file, entry)) return false;
    const expected = Buffer.from(record);
    const bytes = Buffer.alloc(expected.length + 1);
    return fs.readSync(fd, bytes, 0, bytes.length, 0) === expected.length &&
      expected.every((byte, index) => bytes[index] === byte) && matchesExclusiveFile(file, entry);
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
  const draft = `${file}.init.${crypto.randomUUID()}`;
  const result = writeExclusiveRecord(draft, record);
  return { draft, result };
}

/**
 * Publish a complete record without replacing a peer. The async cache path uses
 * the nonblocking equivalent for volumes that cannot publish hard links.
 * @param {string} file
 * @param {string} record
 */
export function publishLockRecord(file, record) {
  const { draft, result } = prepareLockDraft(file, record);
  try {
    if (result.ok === false) throw result.error;
    if (!matchesExclusiveFile(draft, result.identity)) throw new Error('Lock draft changed before publication');
    try {
      fs.linkSync(draft, file);
    } catch (error) {
      if (!isHardLinkUnavailable(error?.code)) throw error;
      publishNoReplace(draft, file);
    }
  } finally {
    if (result.identity) removeOwnedFile(draft, result.identity);
  }
}
