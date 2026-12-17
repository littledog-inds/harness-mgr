// Atomic snapshot restore (sync and async) with pre-restore safety snapshot and rollback support.

import {
  commitExactRestoreRemovals,
  commitExactRestoreRemovalsAsync,
  isRecordedCapturedDirTarget,
  planExactRestoreRemovals,
  planExactRestoreRemovalsAsync,
} from '../backup-exact-restore.js';
import {
  buildAsyncDryRunRestoreItems,
  buildDryRunRestoreItem,
  checkApprovedRestorePlan,
  checkApprovedRestorePlanAsync,
  resolveRefInStore,
  resolveRefInStoreAsync,
  verifyPreRestoreAgainstPreview,
} from '../backup-ops.js';
import { PATH_HYGIENE_TRIGGER, refusePathFileRestore } from '../backup-path-hygiene.js';
import { buildManagedCopyReplacementMap } from '../backup-sidecars.js';
import { DANGLING_BACKUP_ACTION } from '../doctor/dangling-links.js';
import {
  readAndVerifyBlob,
  readAndVerifyBlobAsync,
  readFileSingleFdForBackup,
  readFileSingleFdForBackupAsync,
} from './blobs.js';
import { MAX_FILE_BYTES, exactFsKey, yieldAsyncTick } from './constants.js';
import {
  loadAllSnapshotsDetailed,
  loadAllSnapshotsDetailedAsync,
  readSnapshotManifestFile,
  readSnapshotManifestFileAsync,
} from './manifests.js';
import {
  classifyPathExclusion,
  getAllowedBackupRoots,
  getBackupStoreDir,
  matchSnapshotEntries,
} from './policy.js';
import {
  buildPreRestoreSnapshotOpts,
  buildRestoreResult,
  commitRestoreItem,
  formatPreRestoreError,
  getRecoveryLinks,
  getRestoreRoots,
  prepareRestoreEntry,
  restoreDanglingInstructionLink,
  undoAbsentRestoreItem,
} from './restore-plan.js';
import { pruneBackupStoreUnlocked, pruneBackupStoreUnlockedAsync } from './retention.js';
import { createBackupSnapshotUnlocked } from './snapshot.js';
import { createBackupSnapshotUnlockedAsync } from './snapshot-async.js';
import { hasExplicitBackupStoreOverride, withBackupStoreLock, withBackupStoreLockAsync } from './store.js';

export function restoreBackupSnapshotUnlocked(dirs, rawId, opts = {}) {
  const resolved = resolveRefInStore(dirs, rawId, loadAllSnapshotsDetailed, opts);
  if (!resolved.ok) return resolved;
  const id = resolved.id;
  const got = readSnapshotManifestFile(dirs.snapshotsDir, id);
  if (!got.ok) return got;

  const { snapshot } = got;
  if (snapshot.trigger === PATH_HYGIENE_TRIGGER) return refusePathFileRestore();
  const dryRun = Boolean(opts.dryRun);
  const targetPath = opts.targetPath ?? undefined;
  const allowedRoots = getAllowedBackupRoots(opts);
  const restoreRoots = getRestoreRoots(allowedRoots);
  const linkEntries = new Map();
  const managedCopyAllowMap = buildManagedCopyReplacementMap(opts, exactFsKey);
  const allowLegacyRemap = snapshot.exactPaths !== true;
  const snapshotEntryKeys = new Set((snapshot.entries || []).map((e) => exactFsKey(e.path)));
  const rawMatchRes = matchSnapshotEntries(snapshot.entries || [], targetPath, id, opts, snapshotEntryKeys, allowLegacyRemap);
  const matchRes = !rawMatchRes.ok && rawMatchRes.code === 'ENOENT' && isRecordedCapturedDirTarget(snapshot, targetPath, opts, exactFsKey) ? { ok: true, entries: [] } : rawMatchRes;
  if (!matchRes.ok) return matchRes;
  if (snapshot.trigger === `auto:${DANGLING_BACKUP_ACTION}`) {
    return restoreDanglingInstructionLink(snapshot, matchRes.entries, allowedRoots, dirs.storeDir, dryRun);
  }

  const verifiedPlan = [];
  const skipped = [];
  const seenResolvedTargets = new Set();
  const prepCtx = {
    id, snapshot, opts, dirs, allowedRoots, restoreRoots, linkEntries,
    managedCopyAllowMap, allowLegacyRemap, snapshotEntryKeys, seenResolvedTargets,
  };

  // Pass 1: Pre-flight safety & SHA-256 verification without retaining buffers
  for (const entry of matchRes.entries) {
    const prep = prepareRestoreEntry(entry, prepCtx);
    if (prep.status === 'error') return prep.error;
    if (prep.status === 'skip') { skipped.push(prep.skipped); continue; }
    if (prep.status === 'plan') { verifiedPlan.push(prep.item); continue; }

    const verified = readAndVerifyBlob(dirs.storeDir, entry.sha256, MAX_FILE_BYTES, { keepBuffer: false });
    if (!verified.ok) {
      return {
        ok: false,
        code: 'ECORRUPT',
        error: `Restore aborted: ${verified.error}`,
        corruptedPath: prep.absTarget,
      };
    }

    verifiedPlan.push({
      path: prep.absTarget,
      sha256: entry.sha256,
      sizeBytes: verified.sizeBytes,
      mode: (Number(entry.mode) & 0o777) || 0o600,
      ...prep.destination,
    });
  }

  const exactPlan = planExactRestoreRemovals(snapshot, { opts, allowedRoots, storeDir: dirs.storeDir, targetPath, verifiedPlan, snapshotEntryKeys, classifyPathExclusion, exactFsKey });
  if (!exactPlan.ok) return { ok: false, code: exactPlan.code || 'EINCOMPLETE', error: exactPlan.error, path: exactPlan.path };
  if (dryRun) {
    const removed = exactPlan.removals.map((r) => ({ path: r.path, sizeBytes: r.sizeBytes, sha256: null, action: r.action }));
    return {
      ok: true,
      dryRun: true,
      snapshotId: id,
      preRestoreSnapshotId: null,
      restored: verifiedPlan.map((p) => buildDryRunRestoreItem(p, readFileSingleFdForBackup, MAX_FILE_BYTES)),
      ...(removed.length > 0 ? { removed } : {}),
      skipped,
    };
  }

  // Pass 2: Pre-restore snapshot with requiredPaths completeness check BEFORE publishing (Round 3 M10)
  // and deferred retention pruning until Pass 3 completes (Round 2 H1).
  const planCheck = checkApprovedRestorePlan(verifiedPlan, opts, readFileSingleFdForBackup, MAX_FILE_BYTES, exactFsKey);
  if (!planCheck.ok) return planCheck;
  let preRestoreSnapshotId = null;
  let preCapturedEntries = [];
  const existingLivePaths = [...verifiedPlan.filter((p) => p.liveExists).map((p) => p.path), ...exactPlan.removals.map((r) => r.path)];
  const recoveryLinks = getRecoveryLinks(verifiedPlan);
  if (existingLivePaths.length || recoveryLinks.length) {
    const preRes = createBackupSnapshotUnlocked(dirs, buildPreRestoreSnapshotOpts(snapshot, id, existingLivePaths, opts), recoveryLinks);
    if (!preRes.ok) return formatPreRestoreError(preRes, false);
    preRestoreSnapshotId = preRes.snapshot.id;
    preCapturedEntries = preRes.snapshot.entries || [];
  }
  const approvedSync = verifyPreRestoreAgainstPreview(verifiedPlan, preCapturedEntries, opts, exactFsKey, preRestoreSnapshotId);
  if (approvedSync.ok !== true) return approvedSync;
  const { expectedHashes: preCapturedHashByPath, expectedModes: preExpectedModes } = approvedSync;

  // Pass 3: Read/verify and write ONE blob at a time; return structured partial restore details on any error (Round 3 M9)
  const restored = [];
  const makePartialFailure = (code, error, failedPath, extra = {}) => ({
    ok: false,
    code,
    error,
    failedPath,
    restored,
    preRestoreSnapshotId,
    preRestoreBackupId: preRestoreSnapshotId,
    ...extra,
  });

  const replacedLinks = new Set(), createdAbsentDirs = new Map();
  for (const item of verifiedPlan) {
    if (item.kind === 'absent') {
      const undone = undoAbsentRestoreItem(item, dirs, allowedRoots, opts, preCapturedHashByPath);
      if (!undone.ok) return makePartialFailure(undone.code, undone.error, item.path);
      restored.push({ path: item.path, sizeBytes: 0, sha256: null, action: 'remove' });
      continue;
    }

    if (item.alreadyMatchesRecovery) {
      continue;
    }

    const blob = item.recovery ? { ok: true, buffer: Buffer.alloc(0) } : readAndVerifyBlob(dirs.storeDir, item.sha256, MAX_FILE_BYTES, { keepBuffer: true });
    if (!blob.ok) {
      return makePartialFailure('ECORRUPT', `Restore aborted during write: ${blob.error}`, item.path, {
        corruptedPath: item.path,
      });
    }

    try {
      commitRestoreItem(item, blob.buffer, preCapturedHashByPath, replacedLinks, false, preExpectedModes, opts.expectedCurrentHashes, createdAbsentDirs, opts.expectedCurrentModes);
      if (item.link) replacedLinks.add(item.link.key);
    } catch (err) {
      return makePartialFailure(err.code || 'EIO', err.message, item.path);
    }

    restored.push({
      path: item.path,
      sizeBytes: blob.buffer.length,
      sha256: item.sha256,
      action: item.action,
    });
  }

  const exactRes = exactPlan.removals.length > 0
    ? commitExactRestoreRemovals(exactPlan.removals, { preCapturedHashByPath, allowedRoots, storeDir: dirs.storeDir, classifyPathExclusion, exactFsKey })
    : { ok: true, removed: [] };
  if (!exactRes.ok) return makePartialFailure(exactRes.code, exactRes.error, exactRes.failedPath, { removed: exactRes.removed });

  let retentionWarning = null;
  if (preRestoreSnapshotId && !opts.skipPrune) {
    const pruneRes = pruneBackupStoreUnlocked(dirs, {
      ...opts,
      keepSnapshotIds: [...new Set([id, preRestoreSnapshotId, ...(Array.isArray(opts.keepSnapshotIds) ? opts.keepSnapshotIds : [])])],
    });
    // A prune that succeeded can still warn (e.g. a blob it could not delete).
    retentionWarning = pruneRes?.ok === false ? pruneRes.error || 'Retention prune could not complete cleanly' : /** @type {any} */ (pruneRes)?.warning || null;
  }

  return buildRestoreResult(id, preRestoreSnapshotId, restored, exactRes, skipped, snapshot, retentionWarning);
}

/**
 * Restore all or selected files from a snapshot.
 *
 * @feature backup-store
 * @feature config-writes
 * @boundary Restores files atomically after a safety snapshot. Replaces destination links and junctions before writing and excludes protected auth paths.
 */
export function restoreBackupSnapshot(id, opts = {}) {
  if (opts.targetPath !== undefined && opts.targetPath !== null && (typeof opts.targetPath !== 'string' || !opts.targetPath.trim())) {
    return { ok: false, code: 'EINVAL', error: 'Restore target path cannot be empty or whitespace' };
  }
  const storeDir = getBackupStoreDir(opts);
  return withBackupStoreLock(storeDir, (dirs) => restoreBackupSnapshotUnlocked(dirs, id, opts), {
    create: false,
    lockless: opts.dryRun === true,
    hasExplicitStoreOverride: hasExplicitBackupStoreOverride(opts),
    lockTimeoutMs: opts.lockTimeoutMs,
    staleLockMs: opts.staleLockMs,
  });
}

export async function restoreBackupSnapshotUnlockedAsync(dirs, rawId, opts = {}) {
  const signal = opts?.signal || null;
  if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup restore cancelled' };
  const resolved = await resolveRefInStoreAsync(dirs, rawId, loadAllSnapshotsDetailedAsync, { ...opts, signal });
  if (!resolved.ok) return resolved;
  const id = resolved.id;
  const got = await readSnapshotManifestFileAsync(dirs.snapshotsDir, id);
  if (signal?.aborted) {
    return { ok: false, code: 'EABORTED', error: 'Backup restore cancelled' };
  }
  if (!got.ok) return got;

  const { snapshot } = got;
  if (snapshot.trigger === PATH_HYGIENE_TRIGGER) return refusePathFileRestore();
  const dryRun = Boolean(opts.dryRun);
  const targetPath = opts.targetPath ?? undefined;
  const allowedRoots = getAllowedBackupRoots(opts);
  const restoreRoots = getRestoreRoots(allowedRoots);
  const linkEntries = new Map();
  const managedCopyAllowMap = buildManagedCopyReplacementMap(opts, exactFsKey);
  const allowLegacyRemap = snapshot.exactPaths !== true;
  const snapshotEntryKeys = new Set((snapshot.entries || []).map((e) => exactFsKey(e.path)));
  const rawMatchRes = matchSnapshotEntries(snapshot.entries || [], targetPath, id, opts, snapshotEntryKeys, allowLegacyRemap);
  const matchRes = !rawMatchRes.ok && rawMatchRes.code === 'ENOENT' && isRecordedCapturedDirTarget(snapshot, targetPath, opts, exactFsKey) ? { ok: true, entries: [] } : rawMatchRes;
  if (!matchRes.ok) return matchRes;
  if (snapshot.trigger === `auto:${DANGLING_BACKUP_ACTION}`) {
    return restoreDanglingInstructionLink(snapshot, matchRes.entries, allowedRoots, dirs.storeDir, dryRun);
  }

  const verifiedPlan = [];
  const skipped = [];
  const seenResolvedTargets = new Set();
  const prepCtx = {
    id, snapshot, opts, dirs, allowedRoots, restoreRoots, linkEntries,
    managedCopyAllowMap, allowLegacyRemap, snapshotEntryKeys, seenResolvedTargets,
  };

  // Pass 1: Pre-flight safety & async SHA-256 verification without retaining buffers
  for (const entry of matchRes.entries) {
    await yieldAsyncTick(signal);
    if (signal?.aborted) {
      return { ok: false, code: 'EABORTED', error: 'Backup restore cancelled' };
    }
    const prep = prepareRestoreEntry(entry, prepCtx);
    if (prep.status === 'error') return prep.error;
    if (prep.status === 'skip') { skipped.push(prep.skipped); continue; }
    if (prep.status === 'plan') { verifiedPlan.push(prep.item); continue; }

    const verified = await readAndVerifyBlobAsync(dirs.storeDir, entry.sha256, MAX_FILE_BYTES, { keepBuffer: false });
    if (!verified.ok) {
      return {
        ok: false,
        code: 'ECORRUPT',
        error: `Restore aborted: ${verified.error}`,
        corruptedPath: prep.absTarget,
      };
    }

    verifiedPlan.push({
      path: prep.absTarget,
      sha256: entry.sha256,
      sizeBytes: verified.sizeBytes,
      mode: (Number(entry.mode) & 0o777) || 0o600,
      ...prep.destination,
    });
  }

  const exactPlan = await planExactRestoreRemovalsAsync(snapshot, { opts, allowedRoots, storeDir: dirs.storeDir, targetPath, verifiedPlan, snapshotEntryKeys, classifyPathExclusion, exactFsKey, signal });
  if (!exactPlan.ok) return { ok: false, code: exactPlan.code || 'EINCOMPLETE', error: exactPlan.error, path: exactPlan.path };
  if (dryRun) {
    const preview = await buildAsyncDryRunRestoreItems(verifiedPlan, readFileSingleFdForBackupAsync, MAX_FILE_BYTES, { signal, yieldTick: yieldAsyncTick });
    if (!preview.ok) return preview;
    const removed = exactPlan.removals.map((r) => ({ path: r.path, sizeBytes: r.sizeBytes, sha256: null, action: r.action }));
    return { ok: true, dryRun: true, snapshotId: id, preRestoreSnapshotId: null, restored: preview.restored, ...(removed.length > 0 ? { removed } : {}), skipped };
  }

  // Pass 2: Pre-restore safety snapshot (async/non-blocking)
  const planCheck = await checkApprovedRestorePlanAsync(verifiedPlan, opts, readFileSingleFdForBackupAsync, MAX_FILE_BYTES, exactFsKey, signal);
  if (!planCheck.ok) return planCheck;
  let preRestoreSnapshotId = null;
  let preCapturedEntries = [];
  const existingLivePaths = [...verifiedPlan.filter((p) => p.liveExists).map((p) => p.path), ...exactPlan.removals.map((r) => r.path)];
  const recoveryLinks = getRecoveryLinks(verifiedPlan);
  if (existingLivePaths.length || recoveryLinks.length) {
    const preRes = await createBackupSnapshotUnlockedAsync(dirs, buildPreRestoreSnapshotOpts(snapshot, id, existingLivePaths, opts), recoveryLinks);
    if (!preRes.ok) return formatPreRestoreError(preRes, true);
    preRestoreSnapshotId = preRes.snapshot.id;
    preCapturedEntries = preRes.snapshot.entries || [];
  }
  const approvedAsync = verifyPreRestoreAgainstPreview(verifiedPlan, preCapturedEntries, opts, exactFsKey, preRestoreSnapshotId);
  if (approvedAsync.ok !== true) return approvedAsync;
  const { expectedHashes: preCapturedHashByPath, expectedModes: preExpectedModes } = approvedAsync;

  // Pass 3: Read/verify and write ONE blob at a time, yielding between entries
  const restored = [];
  const makePartialFailure = (code, error, failedPath, extra = {}) => ({
    ok: false,
    code,
    error,
    failedPath,
    restored,
    preRestoreSnapshotId,
    preRestoreBackupId: preRestoreSnapshotId,
    ...extra,
  });

  const replacedLinks = new Set(), createdAbsentDirs = new Map();
  for (const item of verifiedPlan) {
    await yieldAsyncTick(signal);
    if (signal?.aborted) {
      return makePartialFailure('EABORTED', 'Backup restore cancelled', item.path);
    }

    if (item.kind === 'absent') {
      const undone = undoAbsentRestoreItem(item, dirs, allowedRoots, opts, preCapturedHashByPath);
      if (!undone.ok) return makePartialFailure(undone.code, undone.error, item.path);
      restored.push({ path: item.path, sizeBytes: 0, sha256: null, action: 'remove' });
      continue;
    }

    if (item.alreadyMatchesRecovery) {
      continue;
    }

    const blob = item.recovery ? { ok: true, buffer: Buffer.alloc(0) } : await readAndVerifyBlobAsync(dirs.storeDir, item.sha256, MAX_FILE_BYTES, { keepBuffer: true });
    if (signal?.aborted) return makePartialFailure('EABORTED', 'Backup restore cancelled', item.path);
    if (!blob.ok) {
      return makePartialFailure('ECORRUPT', `Restore aborted during write: ${blob.error}`, item.path, {
        corruptedPath: item.path,
      });
    }

    // Validate physical parent containment AFTER async decompression and BEFORE creating directories
    try {
      await commitRestoreItem(item, blob.buffer, preCapturedHashByPath, replacedLinks, true, preExpectedModes, opts.expectedCurrentHashes, createdAbsentDirs, opts.expectedCurrentModes);
      if (item.link) replacedLinks.add(item.link.key);
    } catch (err) {
      return makePartialFailure(err.code || 'EIO', err.message, item.path);
    }

    restored.push({
      path: item.path,
      sizeBytes: blob.buffer.length,
      sha256: item.sha256,
      action: item.action,
    });
  }

  const exactRes = exactPlan.removals.length > 0
    ? await commitExactRestoreRemovalsAsync(exactPlan.removals, { preCapturedHashByPath, allowedRoots, storeDir: dirs.storeDir, classifyPathExclusion, exactFsKey, signal })
    : { ok: true, removed: [] };
  if (!exactRes.ok) return makePartialFailure(exactRes.code, exactRes.error, exactRes.failedPath, { removed: exactRes.removed });

  let retentionWarning = null;
  if (preRestoreSnapshotId && !opts.skipPrune) {
    await yieldAsyncTick(null);
    const pruneRes = await pruneBackupStoreUnlockedAsync(dirs, {
      ...opts,
      keepSnapshotIds: [...new Set([id, preRestoreSnapshotId, ...(Array.isArray(opts.keepSnapshotIds) ? opts.keepSnapshotIds : [])])],
    });
    // A prune that succeeded can still warn (e.g. a blob it could not delete).
    retentionWarning = pruneRes?.ok === false ? pruneRes.error || 'Retention prune could not complete cleanly' : /** @type {any} */ (pruneRes)?.warning || null;
  }

  return buildRestoreResult(id, preRestoreSnapshotId, restored, exactRes, skipped, snapshot, retentionWarning);
}

export async function restoreBackupSnapshotAsync(id, opts = {}) {
  if (opts.targetPath !== undefined && opts.targetPath !== null && (typeof opts.targetPath !== 'string' || !opts.targetPath.trim())) {
    return { ok: false, code: 'EINVAL', error: 'Restore target path cannot be empty or whitespace' };
  }
  const storeDir = getBackupStoreDir(opts);
  return withBackupStoreLockAsync(
    storeDir,
    (dirs) => restoreBackupSnapshotUnlockedAsync(dirs, id, opts),
    {
      create: false,
      lockless: opts.dryRun === true,
      hasExplicitStoreOverride: hasExplicitBackupStoreOverride(opts),
      lockTimeoutMs: opts.lockTimeoutMs,
      staleLockMs: opts.staleLockMs,
      signal: opts.signal,
    }
  );
}
