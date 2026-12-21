// Backup snapshot listing, lookup, entry reading, pinning, deletion, and creation receipts.

import { undoCreation, validCreationPath } from '../backup-created-file.js';
import {
  deleteSnapshotUnlocked,
  deleteSnapshotUnlockedAsync,
  pinSnapshotUnlocked,
  pinSnapshotUnlockedAsync,
  resolveRefInStore,
  resolveRefInStoreAsync,
  selectUndoSnapshotInStore,
} from '../backup-ops.js';
import {
  gcAllOrphanedBackupSidecars,
  gcAllOrphanedBackupSidecarsAsync,
  publishDotfilesCreationsUnlocked,
} from '../backup-sidecars.js';
import { resolveClosestPhysicalPath } from '../physical-dir.js';
import {
  readAndVerifyBlob,
  readFileSingleFdForBackup,
  writeFileAtomicSecure,
  writeFileAtomicSecureAsync,
} from './blobs.js';
import { MAX_FILE_BYTES, MAX_MANIFEST_BYTES, SHA256_HEX_RE, exactFsKey, yieldAsyncTick } from './constants.js';
import {
  joinGcWarning,
  loadAllSnapshotsDetailed,
  loadAllSnapshotsDetailedAsync,
  noteGcError,
  readSnapshotManifestFile,
  readSnapshotManifestFileAsync,
  scanBlobSizes,
  scanBlobSizesAsync,
} from './manifests.js';
import { getBackupStoreDir } from './policy.js';
import { gcUnreferencedBlobs, gcUnreferencedBlobsAsync } from './retention.js';
import { createBackupSnapshotUnlockedAsync } from './snapshot-async.js';
import {
  hasExplicitBackupStoreOverride,
  validateBackupStoreDirs,
  withBackupStoreLock,
  withBackupStoreLockAsync,
} from './store.js';

export function listBackupSnapshots(opts = {}) {
  const storeDir = getBackupStoreDir(opts);
  const dirs = validateBackupStoreDirs(storeDir, { create: false, isWsl: opts?.isWsl, mountsText: opts?.mountsText });
  if (!dirs.ok) return dirs;
  if (!dirs.exists) {
    return {
      ok: true,
      storeDir: dirs.storeDir,
      snapshots: [],
      totalBlobBytes: 0,
      blobCount: 0,
      scanErrors: [],
    };
  }

  const loaded = loadAllSnapshotsDetailed(dirs.snapshotsDir);
  const { sizes, totalBytes, errors: blobScanErrors } = scanBlobSizes(dirs.blobsDir);

  const snapshots = loaded.records.map(({ snapshot: s }) => {
    const entries = Array.isArray(s.entries) ? s.entries : [];
    const totalSizeBytes = entries.reduce((sum, e) => sum + (Number(e?.sizeBytes) || 0), 0);
    return {
      id: s.id,
      createdAt: s.createdAt,
      trigger: s.trigger,
      pinned: s.pinned === true,
      ...(typeof s.scope === 'string' ? { scope: s.scope } : {}),
      note: s.note || '',
      platform: s.platform || process.platform,
      hmVersion: s.hmVersion || '',
      entryCount: entries.length,
      skippedCount: Array.isArray(s.skipped) ? s.skipped.length : 0,
      totalSizeBytes,
    };
  });

  return {
    ok: true,
    storeDir: dirs.storeDir,
    snapshots,
    totalBlobBytes: totalBytes,
    blobCount: sizes.size,
    scanErrors: loaded.scanErrors,
    blobScanErrors,
  };
}

export async function listBackupSnapshotsAsync(opts = {}) {
  const signal = opts?.signal || null;
  if (signal?.aborted) {
    return { ok: false, code: 'EABORTED', error: 'Backup list cancelled' };
  }
  await yieldAsyncTick(signal);
  if (signal?.aborted) {
    return { ok: false, code: 'EABORTED', error: 'Backup list cancelled' };
  }
  const storeDir = getBackupStoreDir(opts);
  const dirs = validateBackupStoreDirs(storeDir, { create: false, isWsl: opts?.isWsl, mountsText: opts?.mountsText });
  if (!dirs.ok) return dirs;
  if (!dirs.exists) {
    return {
      ok: true,
      storeDir: dirs.storeDir,
      snapshots: [],
      totalBlobBytes: 0,
      blobCount: 0,
      scanErrors: [],
    };
  }

  const [loaded, blobScan] = await Promise.all([
    loadAllSnapshotsDetailedAsync(dirs.snapshotsDir, { signal }),
    scanBlobSizesAsync(dirs.blobsDir, { signal }),
  ]);
  if (signal?.aborted) {
    return { ok: false, code: 'EABORTED', error: 'Backup list cancelled' };
  }

  const snapshots = loaded.records.map(({ snapshot: s }) => {
    const entries = Array.isArray(s.entries) ? s.entries : [];
    const totalSizeBytes = entries.reduce((sum, e) => sum + (Number(e?.sizeBytes) || 0), 0);
    return {
      id: s.id,
      createdAt: s.createdAt,
      trigger: s.trigger,
      pinned: s.pinned === true,
      ...(typeof s.scope === 'string' ? { scope: s.scope } : {}),
      note: s.note || '',
      platform: s.platform || process.platform,
      hmVersion: s.hmVersion || '',
      entryCount: entries.length,
      skippedCount: Array.isArray(s.skipped) ? s.skipped.length : 0,
      totalSizeBytes,
    };
  });

  return {
    ok: true,
    storeDir: dirs.storeDir,
    snapshots,
    totalBlobBytes: blobScan.totalBytes,
    blobCount: blobScan.sizes.size,
    scanErrors: loaded.scanErrors,
    blobScanErrors: blobScan.errors,
  };
}

export function resolveBackupSnapshotRef(ref, opts = {}) {
  const dirs = validateBackupStoreDirs(getBackupStoreDir(opts), { create: false });
  if (!dirs.ok) return dirs;
  return resolveRefInStore(dirs, ref, loadAllSnapshotsDetailed, opts);
}

export function findUndoBackupSnapshot(opts = {}) {
  const dirs = validateBackupStoreDirs(getBackupStoreDir(opts), { create: false });
  if (!dirs.ok) return dirs;
  return selectUndoSnapshotInStore(dirs, loadAllSnapshotsDetailed, { ...opts, readSnapshotManifestFile });
}

export function getBackupSnapshot(id, opts = {}) {
  const storeDir = getBackupStoreDir(opts);
  const dirs = validateBackupStoreDirs(storeDir, { create: false, isWsl: opts?.isWsl, mountsText: opts?.mountsText });
  if (!dirs.ok) return dirs;
  const resolved = resolveRefInStore(dirs, id, loadAllSnapshotsDetailed, opts);
  if (!resolved.ok) return resolved;
  const res = readSnapshotManifestFile(dirs.snapshotsDir, resolved.id);
  if (!res.ok) return res;
  return { ok: true, snapshot: res.snapshot, fileId: res.fileId, filePath: res.filePath, storeDir: dirs.storeDir };
}

export async function getBackupSnapshotAsync(id, opts = {}) {
  const signal = opts?.signal || null;
  if (signal?.aborted) {
    return { ok: false, code: 'EABORTED', error: 'Backup read cancelled' };
  }
  await yieldAsyncTick(signal);
  if (signal?.aborted) {
    return { ok: false, code: 'EABORTED', error: 'Backup read cancelled' };
  }
  const storeDir = getBackupStoreDir(opts);
  const dirs = validateBackupStoreDirs(storeDir, { create: false, isWsl: opts?.isWsl, mountsText: opts?.mountsText });
  if (!dirs.ok) return dirs;
  const resolved = await resolveRefInStoreAsync(dirs, id, loadAllSnapshotsDetailedAsync, opts);
  if (!resolved.ok) return resolved;
  const res = await readSnapshotManifestFileAsync(dirs.snapshotsDir, resolved.id);
  if (signal?.aborted) {
    return { ok: false, code: 'EABORTED', error: 'Backup read cancelled' };
  }
  if (!res.ok) return res;
  return { ok: true, snapshot: res.snapshot, fileId: res.fileId, filePath: res.filePath, storeDir: dirs.storeDir };
}

/**
 * Raw bytes of one regular-file entry of a snapshot, matched by exact recorded path. Reads only from the
 * content-addressed store (never the live path) and verifies the blob hash. Callers must redact before display.
 *
 * @param {string} id
 * @param {string} entryPath
 * @param {Record<string, any>} [opts]
 * @returns {{ ok: boolean, buffer?: Buffer, entry?: Record<string, any>, code?: string, error?: string }}
 */
export function readBackupEntryBytes(id, entryPath, opts = {}) {
  if (typeof entryPath !== 'string' || !entryPath.trim()) {
    return { ok: false, code: 'EINVAL', error: 'Entry path cannot be empty' };
  }
  return withBackupStoreLock(
    getBackupStoreDir(opts),
    (dirs) => {
      if (!dirs.exists) return { ok: false, code: 'ENOENT', error: `Snapshot "${String(id ?? '')}" not found` };
      const got = readSnapshotManifestFile(dirs.snapshotsDir, id);
      if (!got.ok) return got;
      const wanted = exactFsKey(entryPath);
      const entry = (got.snapshot.entries || []).find((e) => e?.kind === 'file' && exactFsKey(e.path) === wanted);
      if (!entry || typeof entry.sha256 !== 'string' || !SHA256_HEX_RE.test(entry.sha256)) {
        return { ok: false, code: 'ENOENT', error: 'Entry not found in snapshot' };
      }
      const blob = readAndVerifyBlob(dirs.storeDir, entry.sha256);
      if (!blob.ok) return { ok: false, code: 'EIO', error: String(blob.error || 'blob unreadable') };
      return { ok: true, buffer: blob.buffer, entry };
    },
    {
      create: false,
      hasExplicitStoreOverride: hasExplicitBackupStoreOverride(opts),
      lockTimeoutMs: opts.lockTimeoutMs,
      staleLockMs: opts.staleLockMs,
    }
  );
}

// A pending receipt cannot authorize removal. Publish under the store lock and
// activate the receipt only for the exact inode linked into the destination.
export async function publishDoctorCreation(id, target, hash, publish, opts = {}) {
  const storeDir = getBackupStoreDir(opts);
  return withBackupStoreLockAsync(storeDir, (dirs) => {
    const got = readSnapshotManifestFile(dirs.snapshotsDir, id);
    if (!got.ok) return got;
    const { snapshot } = got;
    const entry = snapshot.entries[0];
    if (snapshot.entries.length !== 1 || snapshot.exactPaths !== true || !validCreationPath(snapshot.trigger, target) ||
        entry?.path !== target || entry.kind !== 'absent' || entry.pending !== true || entry.createdSha256 !== hash) {
      return { ok: false, error: 'The pending creation receipt does not match this edit.' };
    }
    entry.fileId = publish();
    entry.pending = false;
    try {
      writeFileAtomicSecure(got.filePath, JSON.stringify(snapshot, null, 2) + '\n', 0o600);
      return { ok: true };
    } catch {
      const rollback = undoCreation(entry, readFileSingleFdForBackup, MAX_FILE_BYTES, resolveClosestPhysicalPath);
      return { ok: false, error: rollback.ok ? 'Receipt update failed. Doctor reverted the creation.' :
        `Receipt update failed after creation. ${rollback.error}` };
    }
  }, { create: false, signal: opts.signal, hasExplicitStoreOverride: hasExplicitBackupStoreOverride(opts) });
}

/** Activate pending `dotfiles-link` creation receipts under the backup store lock (#645). */
export function publishDotfilesCreations(id, createdEntries, opts = {}) {
  if (!id || !Array.isArray(createdEntries)) return { ok: true };
  const maxManifestBytes = Number(opts.maxManifestBytes) > 0 ? Number(opts.maxManifestBytes) : MAX_MANIFEST_BYTES;
  return withBackupStoreLock(
    getBackupStoreDir(opts),
    (dirs) => publishDotfilesCreationsUnlocked(dirs, id, createdEntries, { exactFsKey, readSnapshotManifestFile, writeFileAtomicSecure, maxManifestBytes }),
    { create: false, hasExplicitStoreOverride: hasExplicitBackupStoreOverride(opts), lockTimeoutMs: opts.lockTimeoutMs, staleLockMs: opts.staleLockMs }
  );
}

const BACKUP_OPS_HELPERS = {
  loadAllSnapshotsDetailed,
  loadAllSnapshotsDetailedAsync,
  readSnapshotManifestFile,
  readSnapshotManifestFileAsync,
  writeFileAtomicSecure,
  writeFileAtomicSecureAsync,
  scanBlobSizes,
  scanBlobSizesAsync,
  gcUnreferencedBlobs,
  gcUnreferencedBlobsAsync,
  gcOrphanedSkillSyncManifests: (storeDir, survivingRecords) => gcAllOrphanedBackupSidecars(storeDir, survivingRecords, noteGcError),
  gcOrphanedSkillSyncManifestsAsync: (storeDir, survivingRecords, o) => gcAllOrphanedBackupSidecarsAsync(storeDir, survivingRecords, noteGcError, o),
  joinGcWarning,
  maxManifestBytes: MAX_MANIFEST_BYTES,
};

/** Pin (or unpin) a snapshot so retention never removes it (#259, #645). */
export function setBackupSnapshotPinned(id, pinned, opts = {}) {
  return withBackupStoreLock(
    getBackupStoreDir(opts),
    (dirs) => pinSnapshotUnlocked(dirs, id, pinned, opts, BACKUP_OPS_HELPERS),
    { create: false, hasExplicitStoreOverride: hasExplicitBackupStoreOverride(opts), lockTimeoutMs: opts.lockTimeoutMs, staleLockMs: opts.staleLockMs }
  );
}

/** Non-blocking async variant of `setBackupSnapshotPinned` for TUI and async callers (#645). */
export async function setBackupSnapshotPinnedAsync(id, pinned, opts = {}) {
  if (opts?.signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup pin cancelled' };
  return withBackupStoreLockAsync(
    getBackupStoreDir(opts),
    (dirs) => pinSnapshotUnlockedAsync(dirs, id, pinned, opts, BACKUP_OPS_HELPERS),
    { create: false, hasExplicitStoreOverride: hasExplicitBackupStoreOverride(opts), lockTimeoutMs: opts.lockTimeoutMs, staleLockMs: opts.staleLockMs, signal: opts.signal }
  );
}

/**
 * Run `fn` under the store lock without waiting: `{ ok: false, code: 'ELOCKED' }` when another
 * process holds it. `fn` receives `{ dirs, createSnapshot }`; `createSnapshot` reuses the held lock.
 */
export function tryWithBackupStoreLock(opts, fn) {
  return withBackupStoreLockAsync(
    getBackupStoreDir(opts),
    (dirs) => fn({ dirs, createSnapshot: (snapOpts) => createBackupSnapshotUnlockedAsync(dirs, snapOpts) }),
    {
      create: true,
      hasExplicitStoreOverride: hasExplicitBackupStoreOverride(opts),
      lockTimeoutMs: 0,
      signal: opts.signal,
    }
  );
}

/**
 * @feature backup-store
 * @boundary Validates snapshot IDs, rejects symlink targets, deletes snapshot metadata under store lock, and garbage-collects unreferenced blobs.
 */
export function deleteBackupSnapshot(id, opts = {}) {
  return withBackupStoreLock(
    getBackupStoreDir(opts),
    (dirs) => deleteSnapshotUnlocked(dirs, id, opts, BACKUP_OPS_HELPERS),
    { create: false, hasExplicitStoreOverride: hasExplicitBackupStoreOverride(opts), lockTimeoutMs: opts.lockTimeoutMs, staleLockMs: opts.staleLockMs }
  );
}

/** Non-blocking async variant of `deleteBackupSnapshot` for TUI and async callers (#645). */
export async function deleteBackupSnapshotAsync(id, opts = {}) {
  if (opts?.signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup delete cancelled' };
  return withBackupStoreLockAsync(
    getBackupStoreDir(opts),
    (dirs) => deleteSnapshotUnlockedAsync(dirs, id, opts, BACKUP_OPS_HELPERS),
    { create: false, hasExplicitStoreOverride: hasExplicitBackupStoreOverride(opts), lockTimeoutMs: opts.lockTimeoutMs, staleLockMs: opts.staleLockMs, signal: opts.signal }
  );
}
