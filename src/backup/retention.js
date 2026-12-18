// Retention pruning, unreferenced blob garbage collection, and stale temp file sweeping.

import fs from 'node:fs';
import path from 'node:path';
import { selectTierExcessIds } from '../backup-policy.js';
import {
  gcAllOrphanedBackupSidecars,
  gcAllOrphanedBackupSidecarsAsync,
  scanAllBackupSidecarSizes,
  scanAllBackupSidecarSizesAsync,
} from '../backup-sidecars.js';
import { PARTIAL_CAPTURE_REASONS, SHA256_HEX_RE, isBackupTempFileName, yieldAsyncTick } from './constants.js';
import {
  joinGcWarning,
  loadAllSnapshotsDetailed,
  loadAllSnapshotsDetailedAsync,
  noteGcError,
  scanBlobSizes,
  scanBlobSizesAsync,
} from './manifests.js';
import { computeBackupScope, computeCompatibleBackupScopes, getBackupStoreDir, resolveBackupPolicy } from './policy.js';
import { hasExplicitBackupStoreOverride, withBackupStoreLock, withBackupStoreLockAsync } from './store.js';

export function gcUnreferencedBlobs(blobsDir, survivingRecords) {
  const errors = [];
  const referenced = new Set();
  for (const rec of survivingRecords) {
    const snap = rec.snapshot || rec;
    for (const entry of snap.entries || []) {
      if (entry?.kind === 'file' && typeof entry.sha256 === 'string' && SHA256_HEX_RE.test(entry.sha256)) {
        referenced.add(entry.sha256);
      }
    }
  }

  let removedBlobs = 0;
  let freedBytes = 0;
  let remainingBytes = 0;
  let d = null;
  try {
    d = fs.opendirSync(blobsDir);
    let ent;
    while ((ent = d.readSync()) !== null) {
      const full = path.join(blobsDir, ent.name);
      if (ent.name.endsWith('.gz')) {
        const sha = ent.name.slice(0, -3);
        // Restrict GC strictly to store-owned <64-hex-sha256>.gz blobs (Round 3 H6)
        if (!SHA256_HEX_RE.test(sha)) continue;
        try {
          const st = fs.lstatSync(full);
          if (!st.isFile() || st.isSymbolicLink()) continue;
          if (!referenced.has(sha)) {
            fs.unlinkSync(full);
            removedBlobs += 1;
            freedBytes += st.size;
          } else {
            remainingBytes += st.size;
          }
        } catch (err) {
          noteGcError(errors, full, err);
        }
      } else if (isBackupTempFileName(ent.name)) {
        try {
          const st = fs.lstatSync(full);
          if (st.isFile() && Date.now() - st.mtimeMs > 5 * 60_000) {
            fs.unlinkSync(full);
          }
        } catch (err) {
          noteGcError(errors, full, err);
        }
      }
    }
  } catch (err) {
    // A missing blobs dir has nothing to scan; any other error is reported.
    noteGcError(errors, blobsDir, err);
  } finally {
    if (d) {
      try {
        d.closeSync();
      } catch {
        // best-effort close of a directory handle; the scan result is already decided
      }
    }
  }
  return { removedBlobs, freedBytes, remainingBytes, errors };
}

export async function gcUnreferencedBlobsAsync(blobsDir, survivingRecords, { signal = null } = {}) {
  const errors = [];
  const referenced = new Set();
  for (const rec of survivingRecords) {
    const snap = rec.snapshot || rec;
    for (const entry of snap.entries || []) {
      if (entry?.kind === 'file' && typeof entry.sha256 === 'string' && SHA256_HEX_RE.test(entry.sha256)) {
        referenced.add(entry.sha256);
      }
    }
  }

  let removedBlobs = 0;
  let freedBytes = 0;
  let remainingBytes = 0;
  let d = null;
  let count = 0;
  try {
    d = await fs.promises.opendir(blobsDir);
    let ent;
    while ((ent = await d.read()) !== null) {
      count += 1;
      if (count % 32 === 0) await yieldAsyncTick(signal);
      const full = path.join(blobsDir, ent.name);
      if (ent.name.endsWith('.gz')) {
        const sha = ent.name.slice(0, -3);
        if (!SHA256_HEX_RE.test(sha)) continue;
        try {
          const st = await fs.promises.lstat(full);
          if (!st.isFile() || st.isSymbolicLink()) continue;
          if (!referenced.has(sha)) {
            await fs.promises.unlink(full);
            removedBlobs += 1;
            freedBytes += st.size;
          } else {
            remainingBytes += st.size;
          }
        } catch (err) {
          noteGcError(errors, full, err);
        }
      } else if (isBackupTempFileName(ent.name)) {
        try {
          const st = await fs.promises.lstat(full);
          if (st.isFile() && Date.now() - st.mtimeMs > 5 * 60_000) {
            await fs.promises.unlink(full);
          }
        } catch (err) {
          noteGcError(errors, full, err);
        }
      }
    }
  } catch (err) {
    // A missing blobs dir has nothing to scan; any other error is reported.
    noteGcError(errors, blobsDir, err);
  } finally {
    if (d) {
      try {
        await d.close();
      } catch {
        // best-effort close of a directory handle; the scan result is already decided
      }
    }
  }
  return { removedBlobs, freedBytes, remainingBytes, errors };
}

/**
 * Next snapshot to prune, or null. Pinned snapshots are never chosen; `manual` ones only with
 * `includeManual`. Tier excess goes first, then (while over the count/size cap) the oldest eligible.
 */
function createRetentionPicker(records, opts, { keepIds, failedIds, referencedBytes, policy = resolveBackupPolicy(opts), unreclaimableSidecarBytes = 0 }) {
  const includeManual = opts.includeManual === true;
  const maxSnapshots = Number.isFinite(Number(opts.maxSnapshots)) && Number(opts.maxSnapshots) >= 1 ? Math.floor(Number(opts.maxSnapshots)) : Infinity;
  const maxStoreBytes = policy.maxStoreBytes;
  const targetScope = opts.scope === null ? null : typeof opts.scope === 'string' && opts.scope && opts.scope !== computeBackupScope(opts) ? opts.scope : computeCompatibleBackupScopes(opts);
  const tierExcess = selectTierExcessIds(records, includeManual, policy.retention, PARTIAL_CAPTURE_REASONS, targetScope);
  const isProtected = (r) => keepIds.has(r.fileId) || failedIds.has(r.fileId) || r.snapshot.pinned === true || (!includeManual && r.snapshot.trigger === 'manual');
  return (list) => {
    const eligible = list.filter((r) => !isProtected(r));
    if (eligible.length === 0) return null;
    const excess = eligible.findLast((r) => tierExcess.has(r.fileId));
    if (excess) return excess;
    const totalBytes = referencedBytes(list);
    if (list.length <= maxSnapshots && (unreclaimableSidecarBytes > maxStoreBytes || !(list.length > 1 && totalBytes > maxStoreBytes && totalBytes > referencedBytes(list.filter(isProtected))))) return null;
    return eligible.findLast((r) => r.snapshot.trigger !== 'manual') || eligible[eligible.length - 1];
  };
}

/** Remove temp files orphaned by a crashed writer. Caller holds the store lock. Returns cleanup errors. */
function sweepStaleManifestTemps({ storeDir, snapshotsDir }) {
  const errors = [];
  for (const dir of [storeDir, snapshotsDir]) {
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch (err) {
      noteGcError(errors, dir, err);
    }
    for (const name of names) {
      if (!isBackupTempFileName(name)) continue;
      try {
        const full = path.join(dir, name);
        const st = fs.lstatSync(full);
        if (st.isFile() && Date.now() - st.mtimeMs > 5 * 60_000) fs.unlinkSync(full);
      } catch (err) {
        noteGcError(errors, path.join(dir, name), err);
      }
    }
  }
  return errors;
}

export function pruneBackupStoreUnlocked(dirs, opts = {}) {
  const { storeDir, blobsDir, snapshotsDir } = dirs;
  const pinnedIds = new Set();
  if (typeof opts.keepSnapshotId === 'string' && opts.keepSnapshotId) pinnedIds.add(opts.keepSnapshotId);
  if (Array.isArray(opts.keepSnapshotIds)) {
    for (const pid of opts.keepSnapshotIds) {
      if (typeof pid === 'string' && pid) pinnedIds.add(pid);
    }
  }

  if (!dirs.exists) {
    return {
      ok: true,
      storeDir,
      prunedSnapshots: [],
      removedBlobs: 0,
      freedBytes: 0,
      remainingSnapshots: 0,
      totalBlobBytes: 0,
      gcSkipped: false,
      scanErrors: [],
      unlinkErrors: [],
    };
  }

  const policy = resolveBackupPolicy(opts);
  const hasExplicitBudget = Boolean(opts?.config) || (Boolean(opts?.retention) && Number.isFinite(Number(opts?.maxStoreBytes)));
  if (policy.configUnreadable && !hasExplicitBudget) {
    return { ok: false, code: 'ECONFIG', error: 'Refused to prune backup store: config.json exists but cannot be read cleanly; fix or reset config.json before pruning.', storeDir, prunedSnapshots: [], removedBlobs: 0, freedBytes: 0, remainingSnapshots: 0, totalBlobBytes: 0, gcSkipped: true, scanErrors: [], unlinkErrors: [] };
  }
  const loaded = loadAllSnapshotsDetailed(snapshotsDir);
  if (!loaded.ok) {
    const { totalBytes } = scanBlobSizes(blobsDir);
    return {
      ok: false,
      code: 'ESCANINCOMPLETE',
      error: `Refused to run blob GC: ${loaded.scanErrors.length} snapshot manifest(s) could not be read cleanly; run \`hm backup verify --repair\` to quarantine them`,
      storeDir,
      prunedSnapshots: [],
      removedBlobs: 0,
      freedBytes: 0,
      remainingSnapshots: loaded.records.length,
      totalBlobBytes: totalBytes,
      gcSkipped: true,
      scanErrors: loaded.scanErrors,
      unlinkErrors: [],
    };
  }

  let records = loaded.records.slice();
  const { sizes: blobSizes, errors: blobScanErrors } = scanBlobSizes(blobsDir);
  const sidecarSizes = scanAllBackupSidecarSizes(storeDir);

  const calcReferencedBytes = (list) => {
    const seen = new Set();
    let total = sidecarSizes.unownedBytes || 0;
    for (const rec of list) {
      const snapId = rec?.snapshot?.id;
      if (snapId && sidecarSizes.bySnapshotId.has(snapId)) {
        total += sidecarSizes.bySnapshotId.get(snapId) || 0;
      }
      for (const e of rec.snapshot.entries || []) {
        if (e?.kind === 'file' && e.sha256 && !seen.has(e.sha256)) {
          seen.add(e.sha256);
          total += blobSizes.get(e.sha256) || 0;
        }
      }
    }
    return total;
  };

  const sweepErrors = sweepStaleManifestTemps(dirs);
  const failedUnlinkIds = new Set();
  const pickPruneCandidate = createRetentionPicker(records, opts, {
    keepIds: pinnedIds, failedIds: failedUnlinkIds, referencedBytes: calcReferencedBytes, policy, unreclaimableSidecarBytes: sidecarSizes.unownedBytes || 0,
  });

  const prunedSnapshots = [];
  const unlinkErrors = [];
  while (true) {
    const victim = pickPruneCandidate(records);
    if (!victim) break;
    let unlinked = false;
    try {
      const st = fs.lstatSync(victim.filePath);
      if (st.isFile() && !st.isSymbolicLink()) {
        fs.unlinkSync(victim.filePath);
        unlinked = true;
      } else {
        unlinkErrors.push({ id: victim.fileId, path: victim.filePath, error: 'Refused to unlink non-file or symlink manifest' });
        failedUnlinkIds.add(victim.fileId);
      }
    } catch (err) {
      if (err?.code === 'ENOENT') {
        unlinked = true;
      } else {
        unlinkErrors.push({ id: victim.fileId, path: victim.filePath, error: err?.message || String(err) });
        failedUnlinkIds.add(victim.fileId);
      }
    }
    if (unlinked) {
      prunedSnapshots.push(victim.fileId);
      records = records.filter((r) => r.fileId !== victim.fileId);
    }
  }

  const gc = gcUnreferencedBlobs(blobsDir, records);
  const sidecarGc = gcAllOrphanedBackupSidecars(storeDir, records, noteGcError);
  const totalRemainingBytes = gc.remainingBytes + sidecarGc.remainingBytes;
  const unreclaimableSidecarBytes = sidecarSizes.unownedBytes;
  const reclaimableRemainingBytes = gc.remainingBytes + Math.max(0, sidecarGc.remainingBytes - unreclaimableSidecarBytes);
  const totalFreedBytes = gc.freedBytes + sidecarGc.freedBytes;
  const budget = policy.maxStoreBytes;
  // A blob the size scan could not read also skews retention, so it is reported with GC failures.
  const gcErrors = [...blobScanErrors, ...sweepErrors, ...(sidecarSizes.errors || []), ...gc.errors, ...sidecarGc.errors];
  const budgetWarning =
    reclaimableRemainingBytes > budget
      ? `Backup store (${totalRemainingBytes} bytes) exceeds ${budget} bytes; only protected snapshots remain`
      : totalRemainingBytes > budget && unreclaimableSidecarBytes > 0
        ? `Backup store (${totalRemainingBytes} bytes) exceeds ${budget} bytes due to ${unreclaimableSidecarBytes} unreclaimable sidecar byte(s)`
        : '';
  const warning = joinGcWarning(budgetWarning, gcErrors);
  return {
    ...(warning ? { warning } : {}),
    ok: unlinkErrors.length === 0,
    ...(unlinkErrors.length > 0
      ? { code: 'EIO', error: `Failed to delete ${unlinkErrors.length} snapshot manifest(s) during prune` }
      : {}),
    storeDir,
    prunedSnapshots,
    removedBlobs: gc.removedBlobs,
    freedBytes: totalFreedBytes,
    remainingSnapshots: records.length,
    totalBlobBytes: gc.remainingBytes,
    ...(sidecarGc.remainingBytes > 0 ? { sidecarBytes: sidecarGc.remainingBytes, totalStoreBytes: totalRemainingBytes } : {}),
    ...(unreclaimableSidecarBytes > 0 ? { unreclaimableSidecarBytes } : {}),
    gcSkipped: false,
    scanErrors: [],
    unlinkErrors,
    gcErrors,
  };
}

export async function pruneBackupStoreUnlockedAsync(dirs, opts = {}) {
  const { storeDir, blobsDir, snapshotsDir } = dirs;
  const cancelSignal = opts.honorAbort ? (opts.signal || null) : null;
  if (cancelSignal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup prune cancelled' };
  const pinnedIds = new Set();
  if (typeof opts.keepSnapshotId === 'string' && opts.keepSnapshotId) pinnedIds.add(opts.keepSnapshotId);
  if (Array.isArray(opts.keepSnapshotIds)) {
    for (const pid of opts.keepSnapshotIds) {
      if (typeof pid === 'string' && pid) pinnedIds.add(pid);
    }
  }

  if (!dirs.exists) {
    return {
      ok: true,
      storeDir,
      prunedSnapshots: [],
      removedBlobs: 0,
      freedBytes: 0,
      remainingSnapshots: 0,
      totalBlobBytes: 0,
      gcSkipped: false,
      scanErrors: [],
      unlinkErrors: [],
    };
  }

  // Standalone prune honors cancellation before/between deletions; post-publish retention cleanup runs uncancellably.
  const policy = resolveBackupPolicy(opts);
  const hasExplicitBudget = Boolean(opts?.config) || (Boolean(opts?.retention) && Number.isFinite(Number(opts?.maxStoreBytes)));
  if (policy.configUnreadable && !hasExplicitBudget) {
    return { ok: false, code: 'ECONFIG', error: 'Refused to prune backup store: config.json exists but cannot be read cleanly; fix or reset config.json before pruning.', storeDir, prunedSnapshots: [], removedBlobs: 0, freedBytes: 0, remainingSnapshots: 0, totalBlobBytes: 0, gcSkipped: true, scanErrors: [], unlinkErrors: [] };
  }
  const [loaded, blobScan, sidecarSizes] = await Promise.all([
    loadAllSnapshotsDetailedAsync(snapshotsDir, { signal: cancelSignal }),
    scanBlobSizesAsync(blobsDir, { signal: cancelSignal }),
    scanAllBackupSidecarSizesAsync(storeDir, { signal: cancelSignal }),
  ]);
  if (cancelSignal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup prune cancelled' };
  if (!loaded.ok) {
    return {
      ok: false,
      code: 'ESCANINCOMPLETE',
      error: `Refused to run blob GC: ${loaded.scanErrors.length} snapshot manifest(s) could not be read cleanly; run \`hm backup verify --repair\` to quarantine them`,
      storeDir,
      prunedSnapshots: [],
      removedBlobs: 0,
      freedBytes: 0,
      remainingSnapshots: loaded.records.length,
      totalBlobBytes: blobScan.totalBytes,
      gcSkipped: true,
      scanErrors: loaded.scanErrors,
      unlinkErrors: [],
    };
  }

  let records = loaded.records.slice();
  const blobSizes = blobScan.sizes;
  const blobScanErrors = blobScan.errors;

  const calcReferencedBytes = (list) => {
    const seen = new Set();
    let total = sidecarSizes.unownedBytes || 0;
    for (const rec of list) {
      const snapId = rec?.snapshot?.id;
      if (snapId && sidecarSizes.bySnapshotId.has(snapId)) {
        total += sidecarSizes.bySnapshotId.get(snapId) || 0;
      }
      for (const e of rec.snapshot.entries || []) {
        if (e?.kind === 'file' && e.sha256 && !seen.has(e.sha256)) {
          seen.add(e.sha256);
          total += blobSizes.get(e.sha256) || 0;
        }
      }
    }
    return total;
  };

  const sweepErrors = sweepStaleManifestTemps(dirs);
  const failedUnlinkIds = new Set();
  const pickPruneCandidate = createRetentionPicker(records, opts, {
    keepIds: pinnedIds, failedIds: failedUnlinkIds, referencedBytes: calcReferencedBytes, policy, unreclaimableSidecarBytes: sidecarSizes.unownedBytes || 0,
  });

  const prunedSnapshots = [];
  const unlinkErrors = [];
  const makePruneAborted = () => ({
    ok: false,
    code: 'EABORTED',
    error: 'Backup prune cancelled',
    storeDir,
    prunedSnapshots,
    removedBlobs: 0,
    freedBytes: 0,
    remainingSnapshots: records.length,
    gcSkipped: true,
    scanErrors: [],
    unlinkErrors,
    gcErrors: [],
  });
  while (true) {
    if (cancelSignal?.aborted) return makePruneAborted();
    const victim = pickPruneCandidate(records);
    if (!victim) break;
    let unlinked = false;
    try {
      const st = await fs.promises.lstat(victim.filePath);
      if (cancelSignal?.aborted) return makePruneAborted();
      if (st.isFile() && !st.isSymbolicLink()) {
        await fs.promises.unlink(victim.filePath);
        unlinked = true;
      } else {
        unlinkErrors.push({ id: victim.fileId, path: victim.filePath, error: 'Refused to unlink non-file or symlink manifest' });
        failedUnlinkIds.add(victim.fileId);
      }
    } catch (err) {
      if (err?.code === 'ENOENT') {
        unlinked = true;
      } else {
        unlinkErrors.push({ id: victim.fileId, path: victim.filePath, error: err?.message || String(err) });
        failedUnlinkIds.add(victim.fileId);
      }
    }
    if (unlinked) {
      prunedSnapshots.push(victim.fileId);
      records = records.filter((r) => r.fileId !== victim.fileId);
    }
    await yieldAsyncTick(cancelSignal);
  }
  if (cancelSignal?.aborted) return makePruneAborted();

  const gc = await gcUnreferencedBlobsAsync(blobsDir, records);
  const sidecarGc = await gcAllOrphanedBackupSidecarsAsync(storeDir, records, noteGcError);
  const totalRemainingBytes = gc.remainingBytes + sidecarGc.remainingBytes;
  const unreclaimableSidecarBytes = sidecarSizes.unownedBytes;
  const reclaimableRemainingBytes = gc.remainingBytes + Math.max(0, sidecarGc.remainingBytes - unreclaimableSidecarBytes);
  const totalFreedBytes = gc.freedBytes + sidecarGc.freedBytes;
  const budget = policy.maxStoreBytes;
  // A blob the size scan could not read also skews retention, so it is reported with GC failures.
  const gcErrors = [...blobScanErrors, ...sweepErrors, ...(sidecarSizes.errors || []), ...gc.errors, ...sidecarGc.errors];
  const budgetWarning =
    reclaimableRemainingBytes > budget
      ? `Backup store (${totalRemainingBytes} bytes) exceeds ${budget} bytes; only protected snapshots remain`
      : totalRemainingBytes > budget && unreclaimableSidecarBytes > 0
        ? `Backup store (${totalRemainingBytes} bytes) exceeds ${budget} bytes due to ${unreclaimableSidecarBytes} unreclaimable sidecar byte(s)`
        : '';
  const warning = joinGcWarning(budgetWarning, gcErrors);
  return {
    ...(warning ? { warning } : {}),
    ok: unlinkErrors.length === 0,
    ...(unlinkErrors.length > 0
      ? { code: 'EIO', error: `Failed to delete ${unlinkErrors.length} snapshot manifest(s) during prune` }
      : {}),
    storeDir,
    prunedSnapshots,
    removedBlobs: gc.removedBlobs,
    freedBytes: totalFreedBytes,
    remainingSnapshots: records.length,
    totalBlobBytes: gc.remainingBytes,
    ...(sidecarGc.remainingBytes > 0 ? { sidecarBytes: sidecarGc.remainingBytes, totalStoreBytes: totalRemainingBytes } : {}),
    ...(unreclaimableSidecarBytes > 0 ? { unreclaimableSidecarBytes } : {}),
    gcSkipped: false,
    scanErrors: [],
    unlinkErrors,
    gcErrors,
  };
}

/**
 * Prune expired backup snapshots and garbage-collect unreferenced blobs under store lock.
 *
 * @feature backup-store
 * @boundary Deletes expired snapshot manifests and unreferenced content-addressed blobs under the backup store lock.
 */
export function pruneBackupStore(opts = {}) {
  const storeDir = getBackupStoreDir(opts);
  return withBackupStoreLock(storeDir, (dirs) => pruneBackupStoreUnlocked(dirs, opts), {
    create: false,
    hasExplicitStoreOverride: hasExplicitBackupStoreOverride(opts),
    lockTimeoutMs: opts.lockTimeoutMs,
    staleLockMs: opts.staleLockMs,
  });
}

export async function pruneBackupStoreAsync(opts = {}) {
  if (opts?.signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup prune cancelled' };
  const storeDir = getBackupStoreDir(opts);
  return withBackupStoreLockAsync(storeDir, (dirs) => pruneBackupStoreUnlockedAsync(dirs, { ...opts, honorAbort: true }), {
    create: false,
    hasExplicitStoreOverride: hasExplicitBackupStoreOverride(opts),
    lockTimeoutMs: opts.lockTimeoutMs,
    staleLockMs: opts.staleLockMs,
    signal: opts.signal,
  });
}
