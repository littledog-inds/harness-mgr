// TUI Doctor post-fix live verification display & 1-step rollback modal helpers (#1027).

import { withApplyProgress } from './apply-progress.js';
import { theme, sanitizeText, getIconMode } from '../ansi.js';
import { getAppVersion } from '../app-version.js';
import {
  POST_FIX_VERIFICATION_STATUS,
  finalizeDoctorFixBatch,
  formatBatchVerificationSummary,
  isInstallerNonRollbackItem,
  isManualRollbackOnlyItem,
  rollbackDoctorFixBatch,
} from '../doctor/post-fix-batch.js';
import {
  applyRollbackToFailurePackets,
  collectDoctorFixFailurePackets,
  groupDoctorFixFailuresByRule,
} from '../doctor/fix-failure-packets.js';

/**
 * Open `hm`'s interactive Bug Report Preview modal pre-filled with redacted Doctor fix failure packets.
 *
 * @param {import('../doctor/fix-failure-packets.js').DoctorFixFailurePacket[]} failurePackets
 * @param {{ state?: any, core?: any, actions?: any }} ctx
 * @param {{ mode?: 'consolidated' | 'per-rule', batchSummary?: Record<string, any> | null }} [opts]
 * @returns {boolean}
 */
export function openDoctorFixFailureBugReport(failurePackets, ctx, opts = {}) {
  if (!Array.isArray(failurePackets) || failurePackets.length === 0) return false;
  const opener = ctx?.actions?.openBugReportModal || ctx?.core?.openBugReportModal;
  if (typeof opener !== 'function') return false;
  opener({
    contextKind: 'doctor',
    doctorFixFailures: failurePackets,
    doctorFixAllFailures: failurePackets,
    doctorFixReportMode: opts.mode === 'per-rule' && failurePackets.length > 1 ? 'per-rule' : 'consolidated',
    doctorFixFailureIndex: 0,
    doctorFixBatchSummary: opts.batchSummary || null,
    includeDiagnostics: true,
  });
  return true;
}

/**
 * Build redacted failure packets and batch summary after a TUI `[F] Fix all` run completes.
 *
 * @param {Array<{ plan: any, result: any }>} failedPairs
 * @param {any} batchVerify
 * @param {number} appliedCount
 * @param {any} state
 */
export function buildTuiDoctorBatchOutcome(failedPairs, batchVerify, appliedCount, state) {
  const failurePackets = collectDoctorFixFailurePackets(
    { failed: failedPairs, verificationBatch: batchVerify },
    { appVersion: state?.appVersion || getAppVersion(), wslInfo: state?.wslInfo }
  );
  const s = batchVerify?.summary;
  const batchSummary = {
    applied: appliedCount,
    ...(s
      ? {
          verifiedLive: s.verifiedLive ?? 0,
          verifiedStatic: s.verifiedStatic ?? 0,
          verificationFailed: s.verificationFailed ?? 0,
        }
      : {}),
  };
  return { failurePackets, batchSummary };
}

/**
 * Open the post-batch rollback/bug-report summary modal after TUI `[F] Fix all` when any fix failed.
 *
 * @param {any} batchVerify
 * @param {{ failurePackets: any[], batchSummary: Record<string, any> | null }} batchOutcome
 * @param {{ state: any, services: any, core: any, actions?: any }} ctx
 */
export function maybeOpenTuiDoctorBatchSummary(batchVerify, batchOutcome, ctx) {
  if (!batchOutcome?.failurePackets?.length) return false;
  const mode = (batchVerify?.summary?.total || 0) > (batchVerify?.summary?.verificationFailed || 0) ? 'failed' : 'all';
  return openDoctorRollbackModal(batchVerify, ctx, {
    mode,
    failurePackets: batchOutcome.failurePackets,
    batchSummary: batchOutcome.batchSummary,
    allowReportOnly: true,
  });
}

/**
 * Resolve initial consolidated/per-rule state when opening the Bug Report Preview modal
 * with Doctor fix failure packets (#1028).
 *
 * @param {Record<string, any>} bugOpts
 */
export function resolveDoctorFixBugReportInit(bugOpts) {
  const allFailures = Array.isArray(bugOpts?.doctorFixAllFailures)
    ? bugOpts.doctorFixAllFailures
    : Array.isArray(bugOpts?.doctorFixFailures)
      ? bugOpts.doctorFixFailures
      : null;
  const groups = groupDoctorFixFailuresByRule(allFailures);
  const reportMode = bugOpts?.doctorFixReportMode === 'per-rule' && groups.length > 1 ? 'per-rule' : 'consolidated';
  const failureIndex =
    groups.length > 0
      ? Math.max(0, Math.min(groups.length - 1, Math.floor(Number(bugOpts?.doctorFixFailureIndex) || 0)))
      : 0;
  const activeFailures =
    allFailures && allFailures.length > 0
      ? reportMode === 'per-rule' && groups[failureIndex]
        ? groups[failureIndex].packets
        : allFailures
      : undefined;
  return { allFailures, reportMode, failureIndex, activeFailures };
}

/**
 * Return the per-rule or consolidated description storage key for an active Bug Report modal.
 *
 * @param {Record<string, any>} bm
 * @returns {string}
 */
export function getDoctorFixDescriptionKey(bm) {
  const groups = groupDoctorFixFailuresByRule(bm?.doctorFixAllFailures);
  if (bm?.doctorFixReportMode === 'per-rule' && groups.length > 1) {
    const idx = Math.max(0, Math.min(groups.length - 1, Math.floor(Number(bm?.doctorFixFailureIndex) || 0)));
    return `rule:${groups[idx].ruleId}`;
  }
  return 'consolidated';
}

/**
 * Rebuild an active Bug Report Preview modal (`bm`) in-place for consolidated vs per-rule Doctor fix failures.
 *
 * @param {any} bugReportMod
 * @param {Record<string, any>} bm
 * @param {'consolidated' | 'per-rule'} nextMode
 * @param {number} nextIndex
 * @returns {boolean}
 */
export function applyDoctorFixBugReportSwitch(bugReportMod, bm, nextMode, nextIndex) {
  const all = Array.isArray(bm?.doctorFixAllFailures) ? bm.doctorFixAllFailures : [];
  const groups = groupDoctorFixFailuresByRule(all);
  if (groups.length <= 1) return false;
  if (!bm.doctorFixUserDescriptions || typeof bm.doctorFixUserDescriptions !== 'object') {
    bm.doctorFixUserDescriptions = {};
  }
  bm.doctorFixUserDescriptions[getDoctorFixDescriptionKey(bm)] = bm.userDescription || '';
  const mode = nextMode === 'per-rule' ? 'per-rule' : 'consolidated';
  const idx = ((Math.floor(Number(nextIndex) || 0) % groups.length) + groups.length) % groups.length;
  const grp = groups[idx];
  const nextKey = mode === 'per-rule' ? `rule:${grp.ruleId}` : 'consolidated';
  const nextUserDesc = bm.doctorFixUserDescriptions[nextKey] || '';
  const activeFailures = mode === 'per-rule' ? grp.packets : all;
  if (bm._draftOpts && typeof bm._draftOpts === 'object') {
    bm._draftOpts = { ...bm._draftOpts, doctorFixFailures: activeFailures };
  }
  const rebuilt = bugReportMod.buildBugReportDraft({
    ...(bm._draftOpts || { contextKind: 'doctor' }),
    doctorFixFailures: activeFailures,
    userDescription: nextUserDesc,
    includeDiagnostics: Boolean(bm.includeDiagnostics),
    diagnosticScope: bm.diagnosticScope,
    includeEnvironmentId: bm.includeEnvironmentId,
  });
  Object.assign(bm, {
    title: rebuilt.title,
    body: rebuilt.body,
    bodyTruncated: rebuilt.bodyTruncated,
    githubUrl: rebuilt.githubUrl,
    urlTruncated: rebuilt.urlTruncated,
    description: rebuilt.description,
    autoDescription: rebuilt.autoDescription,
    userDescription: rebuilt.userDescription,
    doctorFixReportMode: mode,
    doctorFixFailureIndex: idx,
    scrollOffset: 0,
    statusKind: 'ok',
    statusMessage:
      mode === 'per-rule'
        ? `Per-rule report ${idx + 1}/${groups.length}: ${grp.ruleId}`
        : `Consolidated report (${all.length} failed fixes across ${groups.length} rules)`,
  });
  return true;
}

/**
 * After a per-rule `gh` issue submit succeeds, mark the current rule group filed and advance to the
 * next unfiled rule if one remains. Returns true if the modal should remain open on the next rule.
 *
 * @param {any} bugReportMod
 * @param {Record<string, any>} bm
 * @returns {boolean}
 */
export function advanceDoctorFixBugReportAfterSubmit(bugReportMod, bm) {
  const groups = groupDoctorFixFailuresByRule(bm?.doctorFixAllFailures);
  if (bm?.doctorFixReportMode !== 'per-rule' || groups.length <= 1) return false;
  if (!Array.isArray(bm.doctorFixFiledIndices)) bm.doctorFixFiledIndices = [];
  if (!bm.doctorFixFiledIndices.includes(bm.doctorFixFailureIndex)) {
    bm.doctorFixFiledIndices.push(bm.doctorFixFailureIndex);
  }
  const nextUnfiled = groups.findIndex((_, i) => !bm.doctorFixFiledIndices.includes(i));
  if (nextUnfiled < 0) return false;
  applyDoctorFixBugReportSwitch(bugReportMod, bm, 'per-rule', nextUnfiled);
  bm.statusKind = 'ok';
  bm.statusMessage = `Created issue (${bm.doctorFixFiledIndices.length}/${groups.length} filed) — next: ${groups[nextUnfiled].ruleId}`;
  return true;
}

/**
 * Open a TUI confirmation modal offering immediate 1-step rollback to the pre-fix backup snapshot(s)
 * when post-fix live verification fails.
 *
 * @param {any} batch
 * @param {{ state: any, services: any, core: any, actions?: any }} ctx
 * @param {{
 *   mode?: 'failed' | 'all',
 *   failurePackets?: import('../doctor/fix-failure-packets.js').DoctorFixFailurePacket[],
 *   batchSummary?: Record<string, any> | null,
 *   allowReportOnly?: boolean,
 * }} [opts]
 */
export function openDoctorRollbackModal(batch, ctx, opts = {}) {
  const { state, services, core } = ctx;
  const s = batch?.summary;
  let failurePackets =
    Array.isArray(opts.failurePackets) && opts.failurePackets.length > 0
      ? opts.failurePackets
      : collectDoctorFixFailurePackets(
          { verificationBatch: batch },
          { appVersion: state?.appVersion || getAppVersion(), wslInfo: state?.wslInfo }
        );
  const batchSummary =
    opts.batchSummary ||
    (s
      ? {
          applied: s.total ?? 0,
          verifiedLive: s.verifiedLive ?? 0,
          verifiedStatic: s.verifiedStatic ?? 0,
          verificationFailed: s.verificationFailed ?? 0,
        }
      : null);
  const hasVerFail = Boolean(s && s.verificationFailed > 0);
  if (!hasVerFail && !(opts.allowReportOnly && failurePackets.length > 0)) return false;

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
  const hasBackups = Boolean(hasVerFail && Array.isArray(s.failedBackupIds) && s.failedBackupIds.length > 0 && failedRollbackable.length > 0);
  const hasUnknownFailedPaths = failedRollbackable.some(
    (it) => (!Array.isArray(it.targetPaths) || it.targetPaths.length === 0) && !it.targetPath
  );
  const mode = opts.mode === 'all' || s?.selectiveRollbackSafe === false || hasUnknownFailedPaths ? 'all' : 'failed';
  const failedItems = s?.failedItems || [];

  const triggerBugReport = (kCtx) =>
    openDoctorFixFailureBugReport(failurePackets, kCtx || ctx, { batchSummary });

  if (!hasBackups) {
    if (!opts.allowReportOnly || failurePackets.length === 0) return false;
    const reportLines = [
      theme.err(`${failurePackets.length} Doctor fix(es) failed or did not verify.`),
      '',
    ];
    for (const pkt of failurePackets.slice(0, 8)) {
      reportLines.push(`${theme.warn('!')} [${sanitizeText(pkt.ruleId)}] (${sanitizeText(pkt.verificationStatus)}) ${sanitizeText(pkt.title)}`);
      const detail = pkt.applyError || pkt.verificationDetail;
      if (detail) reportLines.push(`  ${theme.subtle(sanitizeText(detail))}`);
    }
    if (failurePackets.length > 8) {
      reportLines.push(theme.muted(`... and ${failurePackets.length - 8} more failed item(s)`));
    }
    reportLines.push(
      '',
      `${theme.accent2('[B] File bug(s) for failed fixes')} — opens redacted Bug Report Preview (never auto-submits).`
    );
    state.confirm = {
      title: `Doctor Fix Summary · ${failurePackets.length} Failed Fix(es)`,
      destructive: false,
      selected: 0,
      lines: reportLines,
      doctorFixFailures: failurePackets,
      onBugReport: triggerBugReport,
      onConfirm: () => {
        triggerBugReport(ctx);
      },
    };
    core.render?.();
    return true;
  }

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
  const applyFailures = failurePackets.filter((p) => p.verificationStatus === 'apply-failed');
  if (applyFailures.length > 0) {
    lines.push(theme.warn(`+ ${applyFailures.length} fix(es) failed to apply (included in [B] bug report).`));
  }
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
  if (failurePackets.length > 0) {
    lines.push(`${theme.accent2('[B] File bug(s) for failed fixes')} — opens redacted Bug Report Preview.`);
  }

  state.confirm = {
    title: `Verification Failed · Roll Back ${mode === 'all' ? 'Batch' : 'Fix'}?`,
    destructive: true,
    selected: 1,
    lines,
    ...(failurePackets.length > 0 ? { doctorFixFailures: failurePackets, onBugReport: triggerBugReport } : {}),
    onConfirm: () => withApplyProgress(ctx, 'Rolling back Doctor fixes', async (setPhase) => {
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
      const updatedPackets = applyRollbackToFailurePackets(failurePackets, rb);
      failurePackets.splice(0, failurePackets.length, ...updatedPackets);
      if (state.modal && Array.isArray(state.modal.doctorFixFailures)) {
        state.modal.doctorFixFailures = applyRollbackToFailurePackets(state.modal.doctorFixFailures, rb);
      }
      if (rb.ok) {
        core.setNotice('ok', `Rolled back ${rb.restored.length} target(s) to pre-fix backup snapshot`);
      } else if (rb.cancelled || restoreCtrl.signal.aborted) {
        core.setNotice('warn', 'Rollback interrupted before all files were restored');
      } else {
        const err = rb.failed?.[0]?.error || rb.unrestorable?.[0]?.reason || 'Rollback failed';
        core.setNotice('warn', `Rollback failed: ${err}`);
      }
      const refresh = core.refreshAfterMutation || (() => core.refreshAll?.(false));
      setPhase('Refreshing inventory');
      await refresh();
    }),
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
