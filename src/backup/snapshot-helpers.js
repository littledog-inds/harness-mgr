// Shared snapshot-creation helpers (budgeting, completeness checks, manifest assembly, link typing).

import fs from 'node:fs';
import path from 'node:path';
import { getAppVersion } from '../app-version.js';
import { computeCompleteCapturedDirs } from '../backup-exact-restore.js';
import { enrichSnapshotManifestV2 } from '../backup-manifest-v2.js';
import { computeProtectedStoreFloor } from '../backup-policy.js';
import { findUnrestorableReservedEntries, recordUnrestorableRequiredPaths } from '../backup-restore-path.js';
import {
  buildManagedLinkEntryMeta,
  buildSnapshotScopeProps,
  scanAllBackupSidecarSizes,
  scanAllBackupSidecarSizesAsync,
} from '../backup-sidecars.js';
import { DANGLING_BACKUP_ACTION, safeDanglingTarget } from '../doctor/dangling-links.js';
import { IS_WIN } from '../platform.js';
import { attachSbomToBackupSnapshot } from '../repro/backup-sbom.js';
import { runWindowsFileOperation } from '../windows-file-operation.js';
import {
  BACKUP_SCHEMA_VERSION,
  MAX_AUTO_SNAPSHOT_ENTRIES,
  MAX_FILE_BYTES,
  MAX_MANIFEST_BYTES,
  MAX_NOTE_LENGTH,
  MAX_SKILL_DIR_BYTES,
  PARTIAL_CAPTURE_REASONS,
  exactFsKey,
  generateSnapshotId,
  positiveInt,
} from './constants.js';
import {
  loadAllSnapshotsDetailed,
  loadAllSnapshotsDetailedAsync,
  scanBlobSizes,
  scanBlobSizesAsync,
} from './manifests.js';
import {
  classifyPathExclusion,
  computeBackupScope,
  isPathWithinAllowedRoots,
  isProtectedBackupAuthPath,
  localCodexHome,
  resolveBackupConfigDir,
  resolveBackupPolicy,
} from './policy.js';

export function markLostPaths(expected, entries, skipped) {
  if (!Array.isArray(expected)) return;
  const captured = new Map(entries.map((e) => [exactFsKey(e.path), e.kind]));
  const reasons = new Map(skipped.map((s) => [exactFsKey(s.path), s.reason]));
  for (const { path: p, kind, unread } of expected) {
    const key = exactFsKey(p);
    const reason = reasons.get(key);
    // A file that turned into a link was stored without its bytes.
    if (captured.get(key) === kind || PARTIAL_CAPTURE_REASONS.has(reason)) continue;
    if (unread && reason === 'binary') continue;
    // Any other reason means the file was replaced after the scan, e.g. by a refused link.
    skipped.push({ path: p, reason: 'not-found' });
  }
}

/** Snapshot header and limits, parsed once for the sync and async create so the two cannot drift. */
export function isPruneBlockedByUnreadableConfig(policy, opts) {
  const hasExplicitBudget = Boolean(opts?.config) || (Boolean(opts?.retention) && Number.isFinite(Number(opts?.maxStoreBytes)));
  return Boolean(policy?.configUnreadable && !hasExplicitBudget);
}

export function snapshotCreateOptions(opts) {
  const triggerRaw = typeof opts.trigger === 'string' && opts.trigger.trim() ? opts.trigger.trim() : 'manual';
  const policy = resolveBackupPolicy(opts);
  const maxStoreBytes = policy.maxStoreBytes;
  const stopAtStoreCap = opts.stopAtStoreCap === true;
  const trigger = triggerRaw === 'manual' || triggerRaw === 'pre-restore' || triggerRaw.startsWith('auto:') ? triggerRaw : 'manual';
  const scope = typeof opts.scope === 'string' ? opts.scope : opts.scope === null ? '' : computeBackupScope(opts);
  return {
    trigger,
    scope,
    pruneBlocked: isPruneBlockedByUnreadableConfig(policy, opts),
    note: typeof opts.note === 'string' ? opts.note.replace(/[\r\n\x00-\x1f\x7f]+/g, ' ').trim().slice(0, MAX_NOTE_LENGTH) : '',
    maxFileBytes: positiveInt(opts.maxFileBytes, MAX_FILE_BYTES),
    maxSkillDirBytes: positiveInt(opts.maxSkillDirBytes, MAX_SKILL_DIR_BYTES),
    maxStoreBytes,
    maxManifestBytes: positiveInt(opts.maxManifestBytes, MAX_MANIFEST_BYTES),
    stopAtStoreCap,
    snapshotBudgetBytes: Math.min(maxStoreBytes, positiveInt(opts.maxSnapshotCompressedBytes, maxStoreBytes)),
    maxSnapshotEntries: positiveInt(opts.maxSnapshotEntries, stopAtStoreCap ? MAX_AUTO_SNAPSHOT_ENTRIES : Infinity),
  };
}

export function readExistingStoreFloorSync(dirs, opts) {
  return computeProtectedStoreFloor(
    loadAllSnapshotsDetailed(dirs.snapshotsDir),
    scanBlobSizes(dirs.blobsDir),
    scanAllBackupSidecarSizes(dirs.storeDir),
    opts
  );
}

export async function readExistingStoreFloorAsync(dirs, opts, signal = null) {
  const [loaded, blobScan, sidecarSizes] = await Promise.all([
    loadAllSnapshotsDetailedAsync(dirs.snapshotsDir, { signal }),
    scanBlobSizesAsync(dirs.blobsDir, { signal }),
    scanAllBackupSidecarSizesAsync(dirs.storeDir, { signal }),
  ]);
  return computeProtectedStoreFloor(loaded, blobScan, sidecarSizes, opts);
}

// Node's Windows lstat identifies a link, but cannot distinguish a junction, a directory
// symlink and a file symlink. Capture the reparse type before removing a dangling link.
export function windowsBackupLinkType(file) {
  // Get-Item loads PowerShell modules and can stall under a headless account.
  // Read the attributes of the link itself, including when its target is absent.
  const script = `
    if ($ExecutionContext.SessionState.LanguageMode -eq 'FullLanguage') {
      $attrs = [IO.File]::GetAttributes($env:HM_BACKUP_LINK)
      if (-not ($attrs -band [IO.FileAttributes]::ReparsePoint)) { exit 1 }
      if (-not ($attrs -band [IO.FileAttributes]::Directory)) { 'file'; exit 0 }
      $kind = [IO.DirectoryInfo]::new($env:HM_BACKUP_LINK).LinkType
    } else {
      $item = Get-Item -Force -LiteralPath $env:HM_BACKUP_LINK
      $kind = $item.LinkType
      if ($kind -eq 'SymbolicLink' -and -not ($item.Attributes -band [IO.FileAttributes]::Directory)) { 'file'; exit 0 }
    }
    if ($kind -eq 'Junction') { 'junction' }
    elseif ($kind -eq 'SymbolicLink') { 'dir' }`;
  const res = runWindowsFileOperation(script, { HM_BACKUP_LINK: file });
  const type = res.stdout?.trim();
  return res.status === 0 && ['junction', 'file', 'dir'].includes(type) ? type : null;
}

/**
 * @feature backup-store
 * @boundary Removes newly staged non-symlink blob files when a snapshot capture is aborted before manifest publish.
 */
export function cleanupStagedBlobs(stagedNewBlobPaths) {
  for (const bp of stagedNewBlobPaths) {
    try {
      const lst = fs.lstatSync(bp);
      if (lst.isFile() && !lst.isSymbolicLink()) {
        fs.unlinkSync(bp);
      }
    } catch {
      // rollback of our own staged blob; one left behind is unreferenced and the next prune removes it
    }
  }
}

export function buildSymlinkSnapshotEntry(absPath, read, item, { trigger, allowedRoots, exclOpts, managedLinkKinds, unmanagedDotfilesTargets }) {
  const rawTarget = read.symlinkTarget;
  const resolvedLinkTarget = path.isAbsolute(rawTarget)
    ? path.resolve(rawTarget)
    : path.resolve(path.dirname(absPath), rawTarget);
  if (isProtectedBackupAuthPath(resolvedLinkTarget)) {
    return { ok: false, reason: 'protected-auth' };
  }
  if (!isPathWithinAllowedRoots(resolvedLinkTarget, allowedRoots)) {
    return { ok: false, reason: 'outside-root' };
  }
  if (trigger === `auto:${DANGLING_BACKUP_ACTION}` && (
    !safeDanglingTarget(absPath, rawTarget, allowedRoots) ||
    classifyPathExclusion(resolvedLinkTarget, exclOpts)
  )) {
    return { ok: false, reason: 'unsafe-link-target' };
  }
  return {
    ok: true,
    entry: {
      path: absPath,
      kind: 'symlink',
      sha256: null,
      sizeBytes: 0,
      mode: read.mode,
      mtimeMs: read.mtimeMs,
      symlinkTarget: rawTarget,
      ...(item.resolvedTarget ? { resolvedTarget: item.resolvedTarget } : {}),
      ...(IS_WIN && trigger === `auto:${DANGLING_BACKUP_ACTION}` ? { restoreLinkType: windowsBackupLinkType(absPath) } : {}),
      ...buildManagedLinkEntryMeta(absPath, managedLinkKinds, exactFsKey, windowsBackupLinkType, unmanagedDotfilesTargets),
    },
  };
}

export function computeBlobBudget(shaPre, uniqueBlobSizes, storeFloor, maxStoreBytes, snapshotBudgetBytes, snapshotCompressedBytes, addedNonProtectedBytes) {
  const alreadyCounted = uniqueBlobSizes.has(shaPre);
  const existingProtectedBytes = storeFloor.protectedBlobSizes?.get(shaPre) || 0;
  const storeHeadroom = Math.max(0, maxStoreBytes - storeFloor.protectedBytes - addedNonProtectedBytes);
  const remainingBudgetBytes = alreadyCounted
    ? Infinity
    : Math.min(Math.max(0, snapshotBudgetBytes - snapshotCompressedBytes), storeHeadroom + existingProtectedBytes);
  return { alreadyCounted, existingProtectedBytes, remainingBudgetBytes };
}

export function validateSnapshotCompleteness(opts, entries, skipped, stagedNewBlobPaths, allowedRoots) {
  // A skipped link counts too: removing it would lose the only record of its target. The caller may
  // exempt a link that leaves the allowed roots, when it reports that removal itself.
  if (opts.requireComplete) skipped.push(...findUnrestorableReservedEntries(entries, allowedRoots));
  const incomplete = opts.requireComplete
    ? skipped.filter((s) => !(s.reason === 'outside-root' && opts.droppableLinks?.includes(s.path)))
    : [];
  if (incomplete.length > 0) {
    // Before publishing, so a refused backup never costs an older snapshot its retention slot.
    cleanupStagedBlobs(stagedNewBlobPaths);
    return {
      ok: false,
      code: 'EPREBACKUP',
      error: `backup skipped ${incomplete.length} file(s): ${incomplete[0].path} (${incomplete[0].reason})`,
      skipped,
    };
  }

  if (Array.isArray(opts.requiredPaths) && opts.requiredPaths.length > 0) {
    const capturedFileKeys = new Set(
      entries.filter((e) => e?.kind === 'file' && typeof e.sha256 === 'string').map((e) => exactFsKey(e.path))
    );
    const unrestorable = recordUnrestorableRequiredPaths(opts.requiredPaths, allowedRoots, skipped);
    const uncaptured = opts.requiredPaths.filter((p) => !capturedFileKeys.has(exactFsKey(p)) || unrestorable.has(p));
    if (uncaptured.length > 0) {
      // Abort BEFORE publishing manifest & clean up staged blobs so no orphan snapshot accumulates (Round 3 M10)
      cleanupStagedBlobs(stagedNewBlobPaths);
      const skipReasons = new Map(skipped.map((s) => [exactFsKey(s.path), s.reason]));
      const details = uncaptured
        .map((p) => `${p} (${skipReasons.get(exactFsKey(p)) || 'not captured'})`)
        .join(', ');
      return {
        ok: false,
        code: 'EPREBACKUP',
        error: `Pre-restore safety snapshot could not capture existing live file(s): ${details}`,
        missingPaths: uncaptured,
        skipped,
      };
    }
  }

  // Before retention sees the manifest: a file that vanished since the caller's scan makes it partial.
  markLostPaths(opts.expectedPaths, entries, skipped);
  return null;
}

export function buildAndValidateSnapshotManifest(dirs, state, opts) {
  const { storeDir, snapshotsDir } = dirs;
  const {
    trigger, scope, note, maxManifestBytes, discoveryScope, captureRoots,
    captureIncompleteRoots, budgetExhausted, entryCapReached, entries, skipped,
    candidateQueue, walkedDirs, stagedNewBlobPaths,
  } = state;
  const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
  const id = generateSnapshotId(nowMs);
  const sbomMeta = attachSbomToBackupSnapshot(storeDir, id, opts);
  const capturedDirs = computeCompleteCapturedDirs(
    candidateQueue.filter((c) => !c.noExactCapture),
    skipped,
    budgetExhausted || entryCapReached,
    exactFsKey,
    walkedDirs
  );
  const snapshot = enrichSnapshotManifestV2({
    schema: BACKUP_SCHEMA_VERSION,
    exactPaths: true,
    ...buildSnapshotScopeProps(opts, discoveryScope, captureRoots, captureIncompleteRoots, budgetExhausted || entryCapReached),
    id,
    createdAt: new Date(nowMs).toISOString(),
    trigger,
    ...(scope ? { scope } : {}),
    note,
    platform: process.platform,
    hmVersion: getAppVersion(),
    ...(sbomMeta ? { sbom: sbomMeta } : {}),
    entries,
    skipped,
    ...(capturedDirs.length > 0 ? { capturedDirs } : {}),
  }, opts, { storeDir, configDir: opts.configDir === null ? '' : resolveBackupConfigDir(opts), discoveryScope, codexHome: localCodexHome(opts) });

  const manifestPayload = JSON.stringify(snapshot, null, 2) + '\n';
  if (Buffer.byteLength(manifestPayload, 'utf8') > maxManifestBytes) {
    cleanupStagedBlobs(stagedNewBlobPaths);
    return {
      ok: false,
      result: {
        ok: false,
        code: 'EMANIFESTSIZE',
        error: `Snapshot manifest (${Buffer.byteLength(manifestPayload, 'utf8')} bytes) exceeds maximum size limit (${maxManifestBytes} bytes).`,
      },
    };
  }
  return { ok: true, id, snapPath: path.join(snapshotsDir, `${id}.json`), snapshot, manifestPayload };
}

export function buildSnapshotSuccessResult(snapshot, storeDir, stats, pruned, retentionWarning) {
  const { deduplicatedCount, newBlobCount, totalRawBytes, snapshotCompressedBytes, budgetExhausted, entryCapReached } = stats;
  return {
    ok: true,
    snapshot,
    storeDir,
    deduplicatedCount,
    newBlobCount,
    totalRawBytes,
    snapshotCompressedBytes,
    pruned,
    ...(budgetExhausted ? { storeCapExhausted: true } : {}),
    ...(entryCapReached ? { entryCapReached: true } : {}),
    ...(retentionWarning ? { retentionWarning, pruneError: retentionWarning } : {}),
  };
}
