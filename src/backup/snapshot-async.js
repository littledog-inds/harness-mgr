// Asynchronous non-blocking backup snapshot creation and pre-mutation backup wrapper.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isBinaryBufferForBackup } from '../backup-catalog-helpers.js';
import { creationReceipt, pinnedRead } from '../backup-created-file.js';
import { appendWalkSkipped, buildManagedCopyEntryMeta, buildManagedLinkKindsMap } from '../backup-sidecars.js';
import { isRemoteOrWslUncPath } from '../ecosystem/shared.js';
import { resolveClosestPhysicalPath } from '../physical-dir.js';
import { readFileSingleFdForBackupAsync, writeBlobAtomicAsync, writeFileAtomicSecureAsync } from './blobs.js';
import { exactFsKey, yieldAsyncTick } from './constants.js';
import { discoverBackupTargetsDetailedAsync, walkDirectoryBoundedAsync } from './discovery.js';
import { classifyPathExclusion, getAllowedBackupRoots, getBackupStoreDir, isBinaryBuffer, resolveBackupConfigDir } from './policy.js';
import { pruneBackupStoreUnlockedAsync } from './retention.js';
import {
  buildAndValidateSnapshotManifest,
  buildSnapshotSuccessResult,
  buildSymlinkSnapshotEntry,
  cleanupStagedBlobs,
  computeBlobBudget,
  readExistingStoreFloorAsync,
  snapshotCreateOptions,
  validateSnapshotCompleteness,
} from './snapshot-helpers.js';
import { hasExplicitBackupStoreOverride, withBackupStoreLockAsync } from './store.js';

async function collectExplicitSnapshotTargetsAsync(opts, exclOpts, trigger, { entries, candidateQueue, walkedDirs, skipped, captureRoots, captureIncompleteRoots }, signal) {
  for (const rawTarget of opts.targets) {
    if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup operation cancelled' };
    if (typeof rawTarget !== 'string' || !rawTarget) continue;
    if (isRemoteOrWslUncPath(rawTarget)) { skipped.push({ path: rawTarget, reason: 'outside-root' }); continue; }
    const abs = path.resolve(rawTarget);
    const earlyExcl = classifyPathExclusion(abs, exclOpts);
    if (earlyExcl) { skipped.push({ path: abs, reason: earlyExcl }); continue; }
    let lst;
    try { lst = await fs.promises.lstat(abs); } catch (err) {
      const receipt = creationReceipt({ ...opts, configDir: resolveBackupConfigDir(opts) }, trigger, abs, err, resolveClosestPhysicalPath);
      if (receipt) entries.push(receipt);
      else skipped.push({ path: abs, reason: err?.code === 'ENOENT' ? 'not-found' : 'read-error' });
      continue;
    }
    if (lst.isDirectory() && opts.fileTargets?.includes(rawTarget)) { skipped.push({ path: abs, reason: 'not-regular-file' }); continue; }
    if (lst.isDirectory() && !lst.isSymbolicLink()) {
      captureRoots.push(abs);
      const walked = await walkDirectoryBoundedAsync(abs, { signal });
      if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup operation cancelled' };
      walkedDirs.push(abs);
      appendWalkSkipped(skipped, walked.skipped, abs, captureIncompleteRoots);
      for (const f of walked.files) candidateQueue.push({ path: f, groupDir: abs });
    } else {
      const tm = opts.targetCategories?.get?.(exactFsKey(abs));
      candidateQueue.push({ path: abs, groupDir: null, ...(typeof tm === 'string' ? { category: tm } : tm?.category ? { category: tm.category } : {}), ...(tm?.shellProfile ? { shellProfile: true } : {}) });
    }
  }
  return null;
}

async function collectCandidateTargetsAsync(opts, exclOpts, trigger, state, signal) {
  const { candidateQueue, walkedDirs, skipped, captureIncompleteRoots } = state;
  if (Array.isArray(opts.targets)) {
    const aborted = await collectExplicitSnapshotTargetsAsync(opts, exclOpts, trigger, state, signal);
    return { aborted, discoveryScope: null };
  }
  const discovery = await discoverBackupTargetsDetailedAsync({ ...opts, signal });
  if (signal?.aborted) return { aborted: { ok: false, code: 'EABORTED', error: 'Backup operation cancelled' }, discoveryScope: null };
  const discoveryScope = discovery.discoveryScope || null;
  for (const r of discoveryScope?.incompleteRoots || []) captureIncompleteRoots.add(r);
  for (const sk of discovery.skipped) skipped.push(sk);
  if (Array.isArray(discovery.walkedDirs)) walkedDirs.push(...discovery.walkedDirs);
  for (const d of discovery.targets) {
    candidateQueue.push({
      path: d.path,
      groupDir: d.groupDir || null,
      category: d.category || null,
      ...(d.shellProfile ? { shellProfile: true } : {}),
      ...(d.noExactCapture ? { noExactCapture: true } : {}),
      ...(d.resolvedTarget ? { resolvedTarget: d.resolvedTarget } : {}),
    });
  }
  return { aborted: null, discoveryScope };
}

async function pruneAfterSnapshotPublishAsync(dirs, id, opts) {
  let pruned = null;
  let retentionWarning = null;
  if (!opts.skipPrune) {
    await yieldAsyncTick(null);
    // The manifest is published: a retention failure must not reach the blob cleanup below.
    try {
      pruned = await pruneBackupStoreUnlockedAsync(dirs, {
        ...opts,
        keepSnapshotId: id,
        keepSnapshotIds: opts.keepSnapshotIds,
      });
    } catch (err) {
      pruned = { ok: false, error: err?.message || String(err) };
    }
    if (pruned && !pruned.ok) {
      retentionWarning = pruned.error || 'Retention prune could not complete cleanly';
    } else if (pruned?.warning) {
      retentionWarning = pruned.warning;
    }
  }
  return { pruned, retentionWarning };
}

function finishSnapshotPrePublishAsync(opts, dirs, state, stats, maxStoreBytes, storeFloor) {
  const { entries, skipped, stagedNewBlobPaths } = state;
  const { snapshotCompressedBytes, addedNonProtectedBytes, stopAtStoreCap } = stats;
  if (snapshotCompressedBytes > maxStoreBytes || storeFloor.protectedBytes + addedNonProtectedBytes > maxStoreBytes) {
    cleanupStagedBlobs(stagedNewBlobPaths);
    return {
      ok: false,
      result: {
        ok: false,
        code: 'ESTORECAP',
        error: `Snapshot compressed size (${snapshotCompressedBytes} bytes) exceeds maximum store limit (${maxStoreBytes} bytes); existing backup history was preserved.`,
      },
    };
  }
  if (stopAtStoreCap && entries.length === 0) {
    cleanupStagedBlobs(stagedNewBlobPaths);
    return {
      ok: false,
      result: {
        ok: true,
        snapshot: null,
        storeDir: dirs.storeDir,
        deduplicatedCount: 0,
        newBlobCount: 0,
        totalRawBytes: 0,
        snapshotCompressedBytes: 0,
        pruned: null,
        storeCapExhausted: true,
        skipped,
      },
    };
  }
  const completeErr = validateSnapshotCompleteness(opts, entries, skipped, stagedNewBlobPaths, state.allowedRoots);
  if (completeErr) return { ok: false, result: completeErr };
  const built = buildAndValidateSnapshotManifest(dirs, state, opts);
  if (!built.ok) return { ok: false, result: built.result };
  return { ok: true, built };
}

/**
 * @param {Record<string, any>} dirs
 * @param {Record<string, any>} [opts]
 * @param {Array<Record<string, any>>} [recoveryLinks]
 * @returns {Promise<Record<string, any>>}
 */
export async function createBackupSnapshotUnlockedAsync(dirs, opts = {}, recoveryLinks = []) {
  const { storeDir, blobsDir } = dirs;
  const signal = opts.signal || null;
  if (signal?.aborted) {
    return { ok: false, code: 'EABORTED', error: 'Backup operation cancelled' };
  }
  const { trigger, scope, pruneBlocked, note, maxFileBytes, maxSkillDirBytes, maxStoreBytes, maxManifestBytes, stopAtStoreCap, snapshotBudgetBytes, maxSnapshotEntries } =
    snapshotCreateOptions(opts);
  const storeFloor = await readExistingStoreFloorAsync(dirs, { ...opts, pruneBlocked }, signal);
  if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup operation cancelled' };
  if (storeFloor.ok === false) return { ok: false, code: 'EIO', error: storeFloor.error || 'Cannot verify backup store size against store cap' };

  const allowedRoots = getAllowedBackupRoots(opts);
  const exclOpts = { allowedRoots, storeDir, configDir: opts.configDir === null ? '' : resolveBackupConfigDir(opts) };
  await yieldAsyncTick(signal);
  if (signal?.aborted) {
    return { ok: false, code: 'EABORTED', error: 'Backup operation cancelled' };
  }

  const entries = [...recoveryLinks], candidateQueue = [], walkedDirs = [], skipped = [], captureRoots = [];
  const captureIncompleteRoots = new Set();
  const managedLinkKinds = buildManagedLinkKindsMap(trigger, opts, exactFsKey);
  const { aborted, discoveryScope } = await collectCandidateTargetsAsync(
    opts, exclOpts, trigger, { entries, candidateQueue, walkedDirs, skipped, captureRoots, captureIncompleteRoots }, signal
  );
  if (aborted) return aborted;

  const seenPaths = new Set();
  const groupBytes = new Map();
  const uniqueBlobSizes = new Map();
  const stagedNewBlobPaths = [];
  let deduplicatedCount = 0;
  let newBlobCount = 0;
  let totalRawBytes = 0;
  let snapshotCompressedBytes = 0;
  let addedNonProtectedBytes = 0;
  let budgetExhausted = false, entryCapReached = false;

  try {
    let processed = 0;
    for (const item of candidateQueue) {
      if (signal?.aborted) {
        cleanupStagedBlobs(stagedNewBlobPaths);
        return { ok: false, code: 'EABORTED', error: 'Backup operation cancelled' };
      }
      processed += 1;
      if (processed % 4 === 0) {
        await yieldAsyncTick(signal);
        if (signal?.aborted) {
          cleanupStagedBlobs(stagedNewBlobPaths);
          return { ok: false, code: 'EABORTED', error: 'Backup operation cancelled' };
        }
      }

      const absPath = path.resolve(item.path);
      const normKey = exactFsKey(absPath);
      if (seenPaths.has(normKey)) continue;
      seenPaths.add(normKey);

      if (stopAtStoreCap && (budgetExhausted || entries.length >= maxSnapshotEntries)) {
        if (!budgetExhausted) entryCapReached = true;
        skipped.push({ path: absPath, reason: budgetExhausted ? 'store-cap' : 'entry-cap' });
        continue;
      }

      const excludedReason = classifyPathExclusion(absPath, exclOpts);
      if (excludedReason) {
        skipped.push({ path: absPath, reason: excludedReason });
        continue;
      }

      const read = pinnedRead(await readFileSingleFdForBackupAsync(absPath, maxFileBytes, opts.expectedFileIds?.[absPath]), opts.expectedFileIds?.[absPath]);
      if (signal?.aborted) {
        cleanupStagedBlobs(stagedNewBlobPaths);
        return { ok: false, code: 'EABORTED', error: 'Backup operation cancelled' };
      }
      const postReadExcl = classifyPathExclusion(absPath, exclOpts);
      if (postReadExcl) {
        skipped.push({ path: absPath, reason: postReadExcl });
        continue;
      }
      if (read.status === 'skip') {
        skipped.push({ path: absPath, reason: read.reason });
        continue;
      }

      if (read.status === 'symlink') {
        const sym = buildSymlinkSnapshotEntry(absPath, read, item, {
          trigger, allowedRoots, exclOpts, managedLinkKinds, unmanagedDotfilesTargets: opts.unmanagedDotfilesTargets,
        });
        if (!sym.ok) skipped.push({ path: absPath, reason: sym.reason });
        else entries.push(sym.entry);
        continue;
      }

      if (isBinaryBufferForBackup(read.buffer, isBinaryBuffer, absPath, item.shellProfile ? 'shell-profile' : item.category)) {
        skipped.push({ path: absPath, reason: 'binary' });
        continue;
      }

      if (item.groupDir) {
        const gKey = exactFsKey(item.groupDir);
        const curBytes = groupBytes.get(gKey) || 0;
        if (curBytes + read.sizeBytes > maxSkillDirBytes) {
          skipped.push({ path: absPath, reason: 'exceeds-dir-cap' });
          captureIncompleteRoots.add(item.groupDir);
          continue;
        }
        groupBytes.set(gKey, curBytes + read.sizeBytes);
      }

      const shaPre = crypto.createHash('sha256').update(read.buffer).digest('hex');
      const { alreadyCounted, existingProtectedBytes, remainingBudgetBytes } = computeBlobBudget(
        shaPre, uniqueBlobSizes, storeFloor, maxStoreBytes, snapshotBudgetBytes, snapshotCompressedBytes, addedNonProtectedBytes
      );

      const blobRes = await writeBlobAtomicAsync(storeDir, blobsDir, read.buffer, { remainingBudgetBytes });
      if (blobRes.createdNew) {
        stagedNewBlobPaths.push(blobRes.blobPath);
      }
      if (signal?.aborted) {
        cleanupStagedBlobs(stagedNewBlobPaths);
        return { ok: false, code: 'EABORTED', error: 'Backup operation cancelled' };
      }
      if (!blobRes.ok && blobRes.code === 'ESTORECAP') {
        if (stopAtStoreCap) {
          budgetExhausted = true;
          skipped.push({ path: absPath, reason: 'store-cap' });
          continue;
        }
        cleanupStagedBlobs(stagedNewBlobPaths);
        return {
          ok: false,
          code: 'ESTORECAP',
          error: `Snapshot compressed size exceeds maximum store limit (${maxStoreBytes} bytes); existing backup history was preserved.`,
        };
      }
      if (!alreadyCounted) {
        uniqueBlobSizes.set(blobRes.sha256, blobRes.compressedBytes);
        snapshotCompressedBytes += blobRes.compressedBytes;
        addedNonProtectedBytes += Math.max(0, blobRes.compressedBytes - existingProtectedBytes);
      }
      if (blobRes.deduplicated) deduplicatedCount += 1;
      else newBlobCount += 1;
      totalRawBytes += read.sizeBytes;

      entries.push({
        path: absPath,
        kind: 'file',
        sha256: blobRes.sha256,
        sizeBytes: read.sizeBytes,
        mode: read.mode,
        mtimeMs: read.mtimeMs,
        // Discovery category (e.g. `statusline`, `harness-config`) for structured restore/export (#664, #667).
        ...(item.category ? { category: item.category } : {}), ...(item.shellProfile ? { shellProfile: true } : {}),
        ...buildManagedCopyEntryMeta(absPath, managedLinkKinds, exactFsKey, opts.unmanagedDotfilesTargets),
      });
    }

    const prePublish = finishSnapshotPrePublishAsync(
      opts,
      dirs,
      {
        trigger, scope, note, maxManifestBytes, discoveryScope, captureRoots,
        captureIncompleteRoots, budgetExhausted, entryCapReached, entries, skipped,
        candidateQueue, walkedDirs, stagedNewBlobPaths, allowedRoots,
      },
      { snapshotCompressedBytes, addedNonProtectedBytes, stopAtStoreCap },
      maxStoreBytes,
      storeFloor
    );
    if (!prePublish.ok) return prePublish.result;

    if (signal?.aborted) {
      cleanupStagedBlobs(stagedNewBlobPaths);
      return { ok: false, code: 'EABORTED', error: 'Backup operation cancelled' };
    }

    const { id, snapPath, snapshot, manifestPayload } = prePublish.built;
    await writeFileAtomicSecureAsync(snapPath, manifestPayload, 0o600);

    const { pruned, retentionWarning } = await pruneAfterSnapshotPublishAsync(dirs, id, opts);

    return buildSnapshotSuccessResult(
      snapshot,
      storeDir,
      { deduplicatedCount, newBlobCount, totalRawBytes, snapshotCompressedBytes, budgetExhausted, entryCapReached },
      pruned,
      retentionWarning
    );
  } catch (err) {
    cleanupStagedBlobs(stagedNewBlobPaths);
    return { ok: false, code: err?.code || 'EIO', error: err?.message || String(err) };
  }
}

export async function createBackupSnapshotAsync(opts = {}) {
  const storeDir = getBackupStoreDir(opts);
  return withBackupStoreLockAsync(
    storeDir,
    (dirs) => createBackupSnapshotUnlockedAsync(dirs, opts),
    {
      create: true,
      hasExplicitStoreOverride: hasExplicitBackupStoreOverride(opts),
      lockTimeoutMs: opts.lockTimeoutMs,
      staleLockMs: opts.staleLockMs,
      signal: opts.signal,
    }
  );
}

export async function createPreMutationBackupAsync(actionName, targetPaths, opts = {}) {
  const safeAction = String(actionName || 'mutation')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'mutation';
  const targets = Array.isArray(targetPaths) ? targetPaths.filter((p) => typeof p === 'string' && p.length > 0) : [];
  if (targets.length === 0) {
    return { ok: false, error: 'No target paths provided for pre-mutation backup' };
  }
  try {
    return await createBackupSnapshotAsync({
      ...opts,
      trigger: `auto:${safeAction}`,
      note: opts.note || `Automatic backup before ${safeAction}`,
      targets,
    });
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}
