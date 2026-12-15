// Doctor fixers: duplicate harness install fixer.
// Split from src/doctor-fixers.js (#485). Zero runtime dependencies; shell: false everywhere.

import fs from 'node:fs';
import {
  AUTO_BACKUP_MOD_URL,
  CLI_DOCTOR_MOD_URL,
  FIX_TIERS,
  UPDATER_MOD_URL,
  collectBatchKeepSnapshotIds,
  loadLazyMod,
} from './shared.js';

// ═════════════════════════════════════════════════════════════════════════════
// Tier 2 Fixer 5: duplicate (duplicate harness installation — reuses unattended dedupe safety checks)
// ═════════════════════════════════════════════════════════════════════════════

async function checkDuplicateActiveCopySafety(harness, dup) {
  const { getDedupeActiveCopyUnsafeReason } = await loadLazyMod('cliDoctor', CLI_DOCTOR_MOD_URL);
  const activeCopy = {
    role: 'ACTIVE',
    source: harness?.source || '',
    path: harness?.activePath || '',
    version: harness?.installedVersion || '',
  };
  return getDedupeActiveCopyUnsafeReason(harness, activeCopy, [dup]);
}

export async function planDuplicateHarnessFix(item) {
  const h = item?.harness;
  const dup = item?.duplicate;
  const base = {
    kind: 'duplicate',
    key: item?.key || `dup:${h?.id || 'harness'}:${dup?.path || ''}`,
    title: item?.title || 'Remove duplicate harness installation',
    fixTier: FIX_TIERS.CONFIRM_WITH_DIFF,
    targetPath: dup?.path || item?.path || null,
    item,
  };
  if (!h || !dup?.removeAction) {
    return { ...base, ok: true, status: 'skipped', reason: 'Duplicate install has no automated removal action' };
  }
  const unsafeReason = await checkDuplicateActiveCopySafety(h, dup);
  if (unsafeReason) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      reason: `Refusing automatic duplicate removal for ${h.name || h.id}: ${unsafeReason}`,
    };
  }
  return {
    ...base,
    ok: true,
    status: 'planned',
    estimatedBytes: Number(dup.sizeBytes || 0),
    summary: `Remove duplicate ${h.name || h.id} (${dup.source}) via ${dup.removeAction.label}`,
    previewLines: [
      `Kept:   ${h.source || 'active'} (${h.activePath || ''})`,
      `Remove: ${dup.source || 'duplicate'} (${dup.path || ''})`,
      `Action: ${dup.removeAction.label}`,
    ],
  };
}

/**
 * Run a duplicate removal only after its pre-mutation backup succeeded (#259).
 * @param {any} harness
 * @param {any} opts
 * @param {() => Promise<any>} remove
 */
export async function applyDuplicateWithBackup(harness, opts, remove) {
  const keepSnapshotIds = collectBatchKeepSnapshotIds(opts);
  const preBackup =
    opts.preBackup ||
    (async () => {
      const auto = await loadLazyMod('autoBackup', AUTO_BACKUP_MOD_URL);
      const snapOpts = { signal: opts.signal, ...(keepSnapshotIds.length > 0 ? { keepSnapshotIds } : {}) };
      // A fix-all run shares one dedupe snapshot across its duplicate removals.
      if (opts.batches?.duplicate) return auto.snapshotForBatch(opts.batches.duplicate, 'dedupe', snapOpts);
      return auto.snapshotBeforeMutation('dedupe', await auto.harnessBackupTargetsAsync([harness?.id]), snapOpts);
    });
  const backup = await preBackup();
  if (backup?.backupId && opts.batches?.keepSnapshotIds instanceof Set) {
    opts.batches.keepSnapshotIds.add(backup.backupId);
  }
  if (opts.signal?.aborted) return { ok: false, cancelled: true, error: 'Cancelled' };
  if (!backup.ok && !opts.force) {
    return {
      ok: false,
      error: `Pre-mutation backup failed (${backup.error}); nothing was removed. Use \`hm dedupe ${harness?.id} --force\` to override.`,
    };
  }
  return remove();
}

export async function applyDuplicateHarnessFix(plan, opts = {}) {
  const h = plan.item?.harness;
  const dup = plan.item?.duplicate;
  const unsafeReason = await checkDuplicateActiveCopySafety(h, dup);
  if (unsafeReason) {
    return { ...plan, ok: false, status: 'failed', error: `Aborted duplicate removal: ${unsafeReason}` };
  }
  const { runDedupeRemovalPlan, removeInstallAction } = await loadLazyMod('updater', UPDATER_MOD_URL);
  const remove = () =>
    runDedupeRemovalPlan([dup], {
      onLine: opts.onLine || (() => {}),
      signal: opts.signal,
      showHeaders: false,
      removeAction: opts.removeInstallAction || removeInstallAction,
    });
  const { watchKeptInstall } = await loadLazyMod('autoBackup', AUTO_BACKUP_MOD_URL);
  const checkKept = h?.activePath && fs.existsSync(h.activePath) ? watchKeptInstall(h.activePath) : null;
  const removeIfStillSafe = async () => {
    // The backup takes time: repeat the kept-copy and overlap checks right before removal.
    const reason = (await checkDuplicateActiveCopySafety(h, dup)) ?? (await checkKept?.([dup?.removeAction], opts.signal));
    return reason ? { ok: false, error: `Aborted duplicate removal: ${reason}` } : remove();
  };
  // An injected remover brings its own guard (tests, embedding callers).
  const res =
    opts.removeInstallAction && !opts.preBackup ? await remove() : await applyDuplicateWithBackup(h, opts, removeIfStillSafe);
  if (!res?.ok) {
    return { ...plan, ok: false, status: 'failed', error: res?.error || 'Duplicate removal failed' };
  }
  return {
    ...plan,
    ok: true,
    status: 'applied',
    freedBytes: Number(dup?.sizeBytes || 0),
    message: `Removed duplicate ${h?.name || ''} (${dup?.source || ''})`,
  };
}
