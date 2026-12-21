// Single-FD TOCTOU-safe file reads, atomic 0600 writes, and gzip blob verification/storage.

import { isPathOrSubtreeWindowsMountInWsl } from '../checked-removal.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { ownFd } from '../file-lock.js';
import path from 'node:path';
import zlib from 'node:zlib';
import { createdFileId, expectedPinId, pinRejectsHardLink } from '../backup-created-file.js';
import { BACKUP_FSYNC_FALLBACK_CODES, writeFileAtomic } from '../fs-safe.js';
import { IS_WIN } from '../platform.js';
import { MAX_FILE_BYTES, SHA256_HEX_RE, gunzipAsync, gzipAsync, sleepAsyncMs } from './constants.js';

/**
 * Write a file atomically with owner-only permissions (0o600 default).
 *
 * @feature backup-store
 * @boundary Writes backup blobs and manifests atomically using exclusive temp files and owner-only permissions.
 */
export function writeFileAtomicSecure(destPath, data, mode = 0o600) {
  const safeMode = (Number(mode) & 0o777) || 0o600;
  writeFileAtomic(destPath, data, { mode: safeMode, mkdir: false, tmpPrefix: '.hm-tmp' });
}

/**
 * Non-blocking atomic write for async backup paths (blob, manifest, restore overwrite).
 * Creates an exclusive temp file (`O_CREAT | O_EXCL | O_WRONLY`), flushes asynchronously,
 * and retries transient Windows rename locks via async timer backoff (never `Atomics.wait`).
 */
export async function writeFileAtomicSecureAsync(destPath, data, mode = 0o600) {
  const safeMode = (Number(mode) & 0o777) || 0o600;
  const dir = path.dirname(destPath);
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  const tmpName = `.hm-tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  let fh = null;
  let createdTmp = false;
  try {
    fh = await fs.promises.open(
      tmpPath,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
      safeMode
    );
    createdTmp = true;
    let offset = 0;
    while (offset < buf.length) {
      const { bytesWritten } = await fh.write(buf, offset, buf.length - offset);
      if (bytesWritten <= 0) {
        throw Object.assign(new Error('Short write while staging atomic backup file'), { code: 'EIO' });
      }
      offset += bytesWritten;
    }
    try {
      await fh.datasync();
    } catch (dsErr) {
      if (!BACKUP_FSYNC_FALLBACK_CODES.has(dsErr?.code)) {
        throw dsErr;
      }
      try {
        await fh.sync();
      } catch (sErr) {
        if (!BACKUP_FSYNC_FALLBACK_CODES.has(sErr?.code)) {
          throw sErr;
        }
      }
    }
    await fh.close();
    fh = null;
    if (!IS_WIN) {
      try {
        await fs.promises.chmod(tmpPath, safeMode);
      } catch {
        // open() created the file with safeMode and umask can only narrow it, so a failed chmod never widens access.
      }
    }
    const retryDelays = IS_WIN ? [10, 20, 40, 80] : [];
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.promises.rename(tmpPath, destPath);
        return;
      } catch (renameErr) {
        const retryable =
          IS_WIN &&
          attempt < retryDelays.length &&
          (renameErr?.code === 'EPERM' || renameErr?.code === 'EBUSY' || renameErr?.code === 'EACCES');
        if (!retryable) throw renameErr;
        await sleepAsyncMs(retryDelays[attempt], null);
      }
    }
  } catch (err) {
    if (fh !== null) {
      try {
        await fh.close();
      } catch {
        // best-effort close on the error path; the original error is rethrown below
      }
      fh = null;
    }
    if (createdTmp) {
      try {
        await fs.promises.unlink(tmpPath);
      } catch {
        // best-effort removal of our own temp file; the original error is rethrown below
      }
    }
    throw err;
  }
}

/**
 * Single-FD TOCTOU-safe bounded file reader (`O_RDONLY | O_NOFOLLOW | O_NONBLOCK` where available).
 */
export function readFileSingleFdForBackup(filePath, maxBytes = MAX_FILE_BYTES, expectId = null) {
  if (isPathOrSubtreeWindowsMountInWsl(filePath, { checkSubtree: false })) return { status: 'skip', reason: 'read-error' };
  if (!fs.constants.O_NOFOLLOW) {
    let lst;
    try {
      lst = fs.lstatSync(filePath);
    } catch (err) {
      return { status: 'skip', reason: err?.code === 'ENOENT' ? 'not-found' : 'read-error' };
    }
    if (lst.isSymbolicLink()) {
      let target = null;
      try {
        target = fs.readlinkSync(filePath);
      } catch {
        return { status: 'skip', reason: 'read-error' };
      }
      return {
        status: 'symlink',
        symlinkTarget: target,
        mode: lst.mode & 0o777,
        mtimeMs: Math.trunc(lst.mtimeMs),
      };
    }
    if (!lst.isFile()) {
      return { status: 'skip', reason: 'not-regular-file' };
    }
  }

  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  try {
    using handle = ownFd(fs.openSync(filePath, openFlags));
    const { fd } = handle;
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      return { status: 'skip', reason: 'not-regular-file' };
    }
    // A pinned capture checks the descriptor before any byte is read: another inode, or the pinned one
    // with a second link, is skipped (#644).
    if (expectId && (createdFileId(st) !== expectedPinId(expectId) || (pinRejectsHardLink(expectId) && st.nlink > 1))) return { status: 'skip', reason: 'changed-identity' };
    if (st.size > maxBytes) {
      return { status: 'skip', reason: 'exceeds-size-cap' };
    }
    const targetLen = Math.min(st.size, maxBytes + 1);
    const buf = Buffer.allocUnsafe(targetLen);
    let offset = 0;
    while (offset < targetLen) {
      const n = fs.readSync(fd, buf, offset, targetLen - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    if (offset > maxBytes) {
      return { status: 'skip', reason: 'exceeds-size-cap' };
    }
    return {
      status: 'file',
      fileId: createdFileId(st),
      buffer: offset === buf.length ? buf : buf.subarray(0, offset),
      sizeBytes: offset,
      mode: st.mode & 0o777,
      mtimeMs: Math.trunc(st.mtimeMs),
    };
  } catch (err) {
    if (err?.code === 'ELOOP') {
      try {
        const lst = fs.lstatSync(filePath);
        const target = fs.readlinkSync(filePath);
        return {
          status: 'symlink',
          symlinkTarget: target,
          mode: lst.mode & 0o777,
          mtimeMs: Math.trunc(lst.mtimeMs),
        };
      } catch {
        return { status: 'skip', reason: 'read-error' };
      }
    }
    if (err?.code === 'ENOENT') return { status: 'skip', reason: 'not-found' };
    if (err?.code === 'EISDIR') return { status: 'skip', reason: 'not-regular-file' };
    return { status: 'skip', reason: 'read-error' };
  }
}

export async function readFileSingleFdForBackupAsync(filePath, maxBytes = MAX_FILE_BYTES, expectId = null) {
  if (isPathOrSubtreeWindowsMountInWsl(filePath, { checkSubtree: false })) return { status: 'skip', reason: 'read-error' };
  if (!fs.constants.O_NOFOLLOW) {
    let lst;
    try {
      lst = await fs.promises.lstat(filePath);
    } catch (err) {
      return { status: 'skip', reason: err?.code === 'ENOENT' ? 'not-found' : 'read-error' };
    }
    if (lst.isSymbolicLink()) {
      let target = null;
      try {
        target = await fs.promises.readlink(filePath);
      } catch {
        return { status: 'skip', reason: 'read-error' };
      }
      return {
        status: 'symlink',
        symlinkTarget: target,
        mode: lst.mode & 0o777,
        mtimeMs: Math.trunc(lst.mtimeMs),
      };
    }
    if (!lst.isFile()) {
      return { status: 'skip', reason: 'not-regular-file' };
    }
  }

  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  let fh = null;
  try {
    fh = await fs.promises.open(filePath, openFlags);
    const st = await fh.stat();
    if (!st.isFile()) {
      return { status: 'skip', reason: 'not-regular-file' };
    }
    // A pinned capture checks the descriptor before any byte is read: another inode, or the pinned one
    // with a second link, is skipped (#644).
    if (expectId && (createdFileId(st) !== expectedPinId(expectId) || (pinRejectsHardLink(expectId) && st.nlink > 1))) return { status: 'skip', reason: 'changed-identity' };
    if (st.size > maxBytes) {
      return { status: 'skip', reason: 'exceeds-size-cap' };
    }
    const targetLen = Math.min(st.size, maxBytes + 1);
    const buf = Buffer.allocUnsafe(targetLen);
    let offset = 0;
    while (offset < targetLen) {
      const { bytesRead } = await fh.read(buf, offset, targetLen - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    if (offset > maxBytes) {
      return { status: 'skip', reason: 'exceeds-size-cap' };
    }
    return {
      status: 'file',
      fileId: createdFileId(st),
      buffer: offset === buf.length ? buf : buf.subarray(0, offset),
      sizeBytes: offset,
      mode: st.mode & 0o777,
      mtimeMs: Math.trunc(st.mtimeMs),
    };
  } catch (err) {
    if (err?.code === 'ELOOP') {
      try {
        const lst = await fs.promises.lstat(filePath);
        const target = await fs.promises.readlink(filePath);
        return {
          status: 'symlink',
          symlinkTarget: target,
          mode: lst.mode & 0o777,
          mtimeMs: Math.trunc(lst.mtimeMs),
        };
      } catch {
        return { status: 'skip', reason: 'read-error' };
      }
    }
    if (err?.code === 'ENOENT') return { status: 'skip', reason: 'not-found' };
    if (err?.code === 'EISDIR') return { status: 'skip', reason: 'not-regular-file' };
    return { status: 'skip', reason: 'read-error' };
  } finally {
    if (fh !== null) {
      try {
        await fh.close();
      } catch {
        // best-effort close of a read-only handle; the result is already decided
      }
    }
  }
}

export function readBlobGzBytes(storeDir, expectedSha256, maxBytes = MAX_FILE_BYTES) {
  if (typeof expectedSha256 !== 'string' || !SHA256_HEX_RE.test(expectedSha256)) {
    return { ok: false, code: 'ECORRUPT', error: 'Invalid blob SHA-256 format' };
  }
  const blobPath = path.join(storeDir, 'blobs', `${expectedSha256}.gz`);
  if (isPathOrSubtreeWindowsMountInWsl(blobPath, { checkSubtree: false })) return { ok: false, code: 'EACCES', reason: 'read-error', error: `Refused Windows-backed WSL mount for blob ${expectedSha256}` };
  const readCap = maxBytes + 128 * 1024;
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  try {
    if (!fs.constants.O_NOFOLLOW) {
      const lst = fs.lstatSync(blobPath);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        return { ok: false, code: 'ECORRUPT', error: `Blob is not a regular file: ${expectedSha256}` };
      }
    }
    using handle = ownFd(fs.openSync(blobPath, openFlags));
    const { fd } = handle;
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > readCap) {
      return { ok: false, code: 'ECORRUPT', error: `Blob invalid or oversized: ${expectedSha256}` };
    }
    const compressedBytes = st.size;
    const buf = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const gzBuf = offset === buf.length ? buf : buf.subarray(0, offset);
    return { ok: true, gzBuf, compressedBytes };
  } catch (err) {
    // A link or a missing file is damage. Any other open error (EACCES, EIO) may pass: `read-error` (#644).
    const reason = ['ENOENT', 'ELOOP', 'EMLINK'].includes(err?.code) ? 'not-regular-file' : 'read-error';
    return { ok: false, code: 'ECORRUPT', reason, error: `Missing or unreadable blob ${expectedSha256}: ${err?.code || err?.message || 'read error'}` };
  }
}

export function readAndVerifyBlob(storeDir, expectedSha256, maxBytes = MAX_FILE_BYTES, { keepBuffer = true } = {}) {
  const gzRead = readBlobGzBytes(storeDir, expectedSha256, maxBytes);
  if (!gzRead.ok) return gzRead;

  let rawBuf;
  try {
    rawBuf = zlib.gunzipSync(gzRead.gzBuf, { maxOutputLength: maxBytes });
  } catch (err) {
    return { ok: false, code: 'ECORRUPT', error: `Failed to decompress blob ${expectedSha256}: ${err?.message || 'gunzip error'}` };
  }

  const actualSha = crypto.createHash('sha256').update(rawBuf).digest('hex');
  if (actualSha !== expectedSha256) {
    return { ok: false, code: 'ECORRUPT', error: `SHA-256 integrity mismatch for blob ${expectedSha256} (got ${actualSha})` };
  }
  return { ok: true, buffer: keepBuffer ? rawBuf : null, sizeBytes: rawBuf.length, compressedBytes: gzRead.compressedBytes, sha256: actualSha };
}

export async function readBlobGzBytesAsync(storeDir, expectedSha256, maxBytes = MAX_FILE_BYTES) {
  if (typeof expectedSha256 !== 'string' || !SHA256_HEX_RE.test(expectedSha256)) {
    return { ok: false, code: 'ECORRUPT', error: 'Invalid blob SHA-256 format' };
  }
  const blobPath = path.join(storeDir, 'blobs', `${expectedSha256}.gz`);
  if (isPathOrSubtreeWindowsMountInWsl(blobPath, { checkSubtree: false })) return { ok: false, code: 'EACCES', reason: 'read-error', error: `Refused Windows-backed WSL mount for blob ${expectedSha256}` };
  const readCap = maxBytes + 128 * 1024;
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  let fh = null;
  try {
    if (!fs.constants.O_NOFOLLOW) {
      const lst = await fs.promises.lstat(blobPath);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        return { ok: false, code: 'ECORRUPT', error: `Blob is not a regular file: ${expectedSha256}` };
      }
    }
    fh = await fs.promises.open(blobPath, openFlags);
    const st = await fh.stat();
    if (!st.isFile() || st.size > readCap) {
      return { ok: false, code: 'ECORRUPT', error: `Blob invalid or oversized: ${expectedSha256}` };
    }
    const compressedBytes = st.size;
    const buf = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const { bytesRead } = await fh.read(buf, offset, st.size - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    const gzBuf = offset === buf.length ? buf : buf.subarray(0, offset);
    return { ok: true, gzBuf, compressedBytes };
  } catch (err) {
    // A link or a missing file is damage. Any other open error (EACCES, EIO) may pass: `read-error` (#644).
    const reason = ['ENOENT', 'ELOOP', 'EMLINK'].includes(err?.code) ? 'not-regular-file' : 'read-error';
    return { ok: false, code: 'ECORRUPT', reason, error: `Missing or unreadable blob ${expectedSha256}: ${err?.code || err?.message || 'read error'}` };
  } finally {
    if (fh !== null) {
      try {
        await fh.close();
      } catch {
        // best-effort close of a read-only handle; the result is already decided
      }
    }
  }
}

export async function readAndVerifyBlobAsync(storeDir, expectedSha256, maxBytes = MAX_FILE_BYTES, { keepBuffer = true } = {}) {
  const gzRead = await readBlobGzBytesAsync(storeDir, expectedSha256, maxBytes);
  if (!gzRead.ok) return gzRead;

  let rawBuf;
  try {
    rawBuf = await gunzipAsync(gzRead.gzBuf, { maxOutputLength: maxBytes });
  } catch (err) {
    return { ok: false, code: 'ECORRUPT', error: `Failed to decompress blob ${expectedSha256}: ${err?.message || 'gunzip error'}` };
  }

  const actualSha = crypto.createHash('sha256').update(rawBuf).digest('hex');
  if (actualSha !== expectedSha256) {
    return { ok: false, code: 'ECORRUPT', error: `SHA-256 integrity mismatch for blob ${expectedSha256} (got ${actualSha})` };
  }
  return { ok: true, buffer: keepBuffer ? rawBuf : null, sizeBytes: rawBuf.length, compressedBytes: gzRead.compressedBytes, sha256: actualSha };
}

/**
 * Write a content-addressed blob atomically.
 * Checks incremental store budget BEFORE writing a new blob when `remainingBudgetBytes` is supplied (Finding #11).
 */
export function writeBlobAtomic(storeDir, blobsDir, rawBuf, { remainingBudgetBytes = Infinity } = {}) {
  const sha256 = crypto.createHash('sha256').update(rawBuf).digest('hex');
  const blobPath = path.join(blobsDir, `${sha256}.gz`);
  let existed = false;
  try {
    const existing = fs.lstatSync(blobPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw Object.assign(new Error(`Refused symlinked or non-file blob path: ${blobPath}`), { code: 'EACCES' });
    }
    existed = true;
    const verified = readAndVerifyBlob(storeDir, sha256, MAX_FILE_BYTES, { keepBuffer: false });
    if (verified.ok) {
      if (existing.size > remainingBudgetBytes) {
        return { ok: false, code: 'ESTORECAP', compressedBytes: existing.size };
      }
      return {
        ok: true,
        sha256,
        blobPath,
        compressedBytes: existing.size,
        deduplicated: true,
        repaired: false,
        createdNew: false,
      };
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }

  const gz = zlib.gzipSync(rawBuf, { level: 6 });
  if (gz.length > remainingBudgetBytes) {
    return { ok: false, code: 'ESTORECAP', compressedBytes: gz.length };
  }
  writeFileAtomicSecure(blobPath, gz, 0o600);
  return {
    ok: true,
    sha256,
    blobPath,
    compressedBytes: gz.length,
    deduplicated: false,
    repaired: existed,
    createdNew: !existed,
  };
}

export async function writeBlobAtomicAsync(storeDir, blobsDir, rawBuf, { remainingBudgetBytes = Infinity } = {}) {
  const sha256 = crypto.createHash('sha256').update(rawBuf).digest('hex');
  const blobPath = path.join(blobsDir, `${sha256}.gz`);
  let existed = false;
  try {
    const existing = await fs.promises.lstat(blobPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw Object.assign(new Error(`Refused symlinked or non-file blob path: ${blobPath}`), { code: 'EACCES' });
    }
    existed = true;
    const verified = await readAndVerifyBlobAsync(storeDir, sha256, MAX_FILE_BYTES, { keepBuffer: false });
    if (verified.ok) {
      if (existing.size > remainingBudgetBytes) {
        return { ok: false, code: 'ESTORECAP', compressedBytes: existing.size };
      }
      return {
        ok: true,
        sha256,
        blobPath,
        compressedBytes: existing.size,
        deduplicated: true,
        repaired: false,
        createdNew: false,
      };
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }

  const gz = await gzipAsync(rawBuf, { level: 6 });
  if (gz.length > remainingBudgetBytes) {
    return { ok: false, code: 'ESTORECAP', compressedBytes: gz.length };
  }
  await writeFileAtomicSecureAsync(blobPath, gz, 0o600);
  return {
    ok: true,
    sha256,
    blobPath,
    compressedBytes: gz.length,
    deduplicated: false,
    repaired: existed,
    createdNew: !existed,
  };
}
