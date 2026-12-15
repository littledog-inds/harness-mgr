// TUI Doctor post-fix live verification display & 1-step rollback modal helpers (#1027).

import { theme, sanitizeText, getIconMode } from '../ansi.js';
import {
  POST_FIX_VERIFICATION_STATUS,
  finalizeDoctorFixBatch,
  formatBatchVerificationSummary,
  isInstallerNonRollbackItem,
  isManualRollbackOnlyItem,
  rollbackDoctorFixBatch,
} from '../doctor/post-fix-batch.js';

/**
 * Open a TUI confirmation modal offering immediate 1-step rollback to the pre-fix backup snapshot(s)
 * when post-fix live verification fails.
 *
 * @param {any} batch
 * @param {{ state: any, services: any, core: any }} ctx
 * @param {{ mode?: 'failed' | 'all' }} [opts]
 */
export function openDoctorRollbackModal(batch, ctx, opts = {}) {
  const { state, services, core } = ctx;
  const s = batch?.summary;
  if (!s || s.verificationFailed === 0) return false;
  const failedRollbackable = (batch?.items || []).filter(
    (it) =>
      it?.verification?.verificationStatus === POST_FIX_VERIFICATION_STATUS.VERIFICATION_FAILED &&
      it?.backupId &&
      !isInstallerNonRollbackItem(it) &&
      !isManualRollbackOnlyItem(it)
  );
  const passingItems = (batch?.items || []).filter(
    (it) => it?.verification?.verificationStatus !== POST_FIX_VERIFICATION_STATUS.VERIFICATION_FAILED
  );
  const hasBackups = Array.isArray(s.failedBackupIds) && s.failedBackupIds.length > 0 && failedRollbackable.length > 0;
  const hasUnknownFailedPaths = failedRollbackable.some(
    (it) => (!Array.isArray(it.targetPaths) || it.targetPaths.length === 0) && !it.targetPath
  );
  const mode = opts.mode === 'all' || s.selectiveRollbackSafe === false || hasUnknownFailedPaths ? 'all' : 'failed';
  const failedItems = s.failedItems || [];

  const lines = [
    theme.err(`${s.verificationFailed} fix(es) failed live post-fix verification — NOT confirmed fixed.`),
    '',
  ];
  for (const fi of failedItems.slice(0, 8)) {
    lines.push(`${theme.warn('!')} [${sanitizeText(fi.kind)}] ${sanitizeText(fi.title || fi.ruleId)}`);
    lines.push(`  ${theme.subtle(sanitizeText(fi.verificationDetail || 'Verification failed'))}`);
    if (fi.restoreCommand) {
      const rbPrefix =
        fi.restoreScope === 'receipt-only'
          ? 'Manual recovery (receipt only): '
          : fi.restoreScope === 'settings-only'
            ? 'Manual settings recovery (settings only): '
            : fi.restoreScope === 'full-snapshot'
              ? 'CLI (full snapshot): '
              : 'CLI: ';
      lines.push(`  ${theme.accent2(`${rbPrefix}${sanitizeText(fi.restoreCommand)}`)}`);
    }
  }
  if (failedItems.length > 8) {
    lines.push(theme.muted(`... and ${failedItems.length - 8} more failed item(s)`));
  }
  if (hasBackups) {
    lines.push('');
    if (mode === 'all' && passingItems.length > 0) {
      const passingNames = passingItems
        .slice(0, 3)
        .map((it) => `[${sanitizeText(it.kind)}] ${sanitizeText(it.title || it.ruleId || it.kind)}`)
        .join(', ');
      const extra = passingItems.length > 3 ? `, +${passingItems.length - 3} more` : '';
      lines.push(theme.warn(`Warning: rolling back the entire batch will ALSO revert ${passingItems.length} passing fix(es): ${passingNames}${extra}.`));
    }
    lines.push(
      hasUnknownFailedPaths
        ? `Target file paths are unknown for a failed fix. Confirm to restore ENTIRE pre-fix backup snapshot(s) across the batch (${s.backupIds.length} snapshot(s); reverts all files in snapshot).`
        : mode === 'all'
          ? `Confirm to roll back the entire batch (${s.backupIds.length} backup snapshot(s)).`
          : `Confirm to roll back failed fix(es) using ${s.failedBackupIds.length} pre-fix backup snapshot(s).`
    );
  }

  if (!hasBackups) return false;
  state.confirm = {
    title: `Verification Failed · Roll Back ${mode === 'all' ? 'Batch' : 'Fix'}?`,
    destructive: true,
    selected: 1,
    lines,
    onConfirm: async () => {
      if (core.isBackupRestoreActive?.()) {
        core.setNotice('warn', 'A backup restore is already in progress');
        return;
      }
      const restoreCtrl = new AbortController();
      const rollbackPromise = (async () => {
        let restoreFn = services?.restoreBackupSnapshot;
        if (typeof restoreFn !== 'function') {
          const mod = await import('../backup.js');
          restoreFn = mod.restoreBackupSnapshotAsync;
        }
        return rollbackDoctorFixBatch(batch, {
          mode,
          ...(hasUnknownFailedPaths ? { allowWholeSnapshotRestore: true } : {}),
          restoreBackupSnapshot: restoreFn,
          signal: restoreCtrl.signal,
        });
      })();
      const tracked =
        typeof core.trackActiveBackupRestore === 'function'
          ? core.trackActiveBackupRestore(rollbackPromise, restoreCtrl)
          : rollbackPromise;
      const rb = await tracked;
      if (rb.ok) {
        core.setNotice('ok', `Rolled back ${rb.restored.length} target(s) to pre-fix backup snapshot`);
      } else if (rb.cancelled || restoreCtrl.signal.aborted) {
        core.setNotice('warn', 'Rollback interrupted before all files were restored');
      } else {
        const err = rb.failed?.[0]?.error || rb.unrestorable?.[0]?.reason || 'Rollback failed';
        core.setNotice('warn', `Rollback failed: ${err}`);
      }
      const refresh = core.refreshAfterMutation || (() => core.refreshAll?.(false));
      await refresh();
    },
  };
  core.render?.();
  return true;
}

/**
 * Present the outcome of a single-item TUI Doctor fix, never silently claiming "Fixed"
 * when live verification failed, and opening a 1-step rollback modal if backed up.
 *
 * @param {any} item
 * @param {any} plan
 * @param {any} res
 * @param {{ state: any, services: any, core: any, actions: any }} ctx
 * @param {any} [batch]
 */
export function reportSingleTuiDoctorFixOutcome(item, plan, res, ctx, batch = null) {
  const { core, actions } = ctx;
  const warnings = Array.isArray(res?.warnings) ? res.warnings : [];
  const vStatus = res?.verificationStatus || res?.verification?.verificationStatus || null;
  const isVerFailed = vStatus === POST_FIX_VERIFICATION_STATUS.VERIFICATION_FAILED || res?.verification?.ok === false;

  if (!res?.ok) {
    actions.showErrorDetails(`Doctor Fix · ${item.kind}`, [
      { path: plan.targetPath || item.kind, error: res?.error || 'Fix failed' },
      ...warnings.map((w) => ({ path: 'backup', error: w })),
    ]);
    return;
  }
  if (res.status === 'skipped' || res.status === 'noop') {
    core.setNotice('info', res.message || 'No changes needed');
    return;
  }
  if (isVerFailed) {
    const detail = res.verificationDetail || res.verification?.verificationDetail || 'Post-fix verification failed';
    const restoreHint = res.verification?.restoreCommand ? ` (${res.verification.restoreCommand})` : '';
    core.setNotice('warn', `Verification failed for ${item.kind}: ${detail}${restoreHint}`);
    if (batch) openDoctorRollbackModal(batch, ctx, { mode: 'failed' });
    return;
  }
  if (res.partial) {
    core.setNotice('warn', res.message || `Partially applied fix for ${item.kind}`);
    return;
  }
  const tag =
    vStatus === POST_FIX_VERIFICATION_STATUS.VERIFIED_LIVE
      ? ' [verified-live]'
      : vStatus === POST_FIX_VERIFICATION_STATUS.VERIFIED_STATIC
        ? ' [verified-static]'
        : '';
  const unattr = Array.isArray(batch?.summary?.unattributedNewErrors) ? batch.summary.unattributedNewErrors : [];
  if (batch && batch.ok === false) {
    const errText =
      unattr.length > 0
        ? `Post-fix scan reported ${unattr.length} unrelated error(s): ${unattr.slice(0, 2).map((e) => sanitizeText(e.title || e.kind)).join('; ')}`
        : 'Post-fix batch verification reported an issue';
    core.setNotice('warn', `${res.message || `Applied fix for ${item.kind}`}${tag}. ${errText}`);
    return;
  }
  if (warnings.length > 0) {
    core.setNotice('warn', `${res.message || `Applied fix for ${item.kind}`}${tag}. ${warnings.join('; ')}`);
  } else {
    core.setNotice('ok', `${res.message || `Applied fix for ${item.kind}`}${tag}`);
  }
}

/**
 * Run consolidated post-batch verification inside the TUI batch modal (`[F] Fix all`),
 * stream the verification summary banner and warnings, and return the batch result.
 *
 * @param {Array<{ plan: any, result: any, startedAt?: number, durationMs?: number }>} appliedPairs
 * @param {(line: string, isErr?: boolean) => void} onLine
 * @param {Record<string, any>} opts
 */
export async function finalizeAndStreamTuiDoctorBatch(appliedPairs, onLine, opts) {
  if (!Array.isArray(appliedPairs) || appliedPairs.length === 0) return null;
  onLine('\nVerifying applied fix(es)...', false);
  const { batch } = await finalizeDoctorFixBatch(appliedPairs, opts);
  if (!batch || batch.summary.total === 0) return batch;
  const ascii = getIconMode() === 'ascii';
  for (const line of formatBatchVerificationSummary(batch, { ascii })) {
    const isErr = line.includes('[verification-failed]') || (line.endsWith('verification-failed') && batch.summary.verificationFailed > 0);
    onLine(line, isErr);
  }
  return batch;
}

/**
 * Best-effort flush of completed deferred TUI fixes into `activity.jsonl` when a later fix
 * in a batch throws, ensuring audit entries are never lost without masking the thrown error.
 *
 * @param {Array<{ plan: any, result: any, startedAt?: number, durationMs?: number }>} appliedPairs
 * @param {{ harnesses?: any[], cwd?: string }} [opts]
 */
export async function flushTuiDoctorFixesOnError(appliedPairs, opts = {}) {
  if (!Array.isArray(appliedPairs) || appliedPairs.length === 0) return;
  try {
    await finalizeDoctorFixBatch(appliedPairs, {
      harnesses: opts.harnesses,
      cwd: opts.cwd || process.cwd(),
      offline: true,
      skipPostVerify: true,
      source: 'tui',
    });
  } catch {
    // Best-effort audit flush; never mask the original exception.
  }
}
