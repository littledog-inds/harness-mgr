// Shared multi-item host harness update/repair runner and batch outcome formatting for TUI log modals (#1017).

import { approvedUpdateGuard } from './update-gating.js';
import { getUiGlyphs, icons, sanitizeText } from '../ansi.js';

/**
 * Format a compact batch outcome count detail (e.g. `3/3 ok`, `2/3 ok, 1 failed`) for
 * Log Modal outcome banners and dismiss notices. Returns `''` when the modal is not a batch run.
 * @param {Record<string, any> | null | undefined} modal
 * @returns {string}
 */
export function formatBatchOutcomeDetail(modal) {
  const batch = modal?.batch;
  if (!batch || typeof batch !== 'object') return '';
  const total = Math.floor(Number(batch.total));
  if (!Number.isFinite(total) || total <= 0) return '';
  const succeeded = Math.max(0, Math.min(total, Math.floor(Number(batch.succeeded) || 0)));
  const failed = Math.max(0, Math.min(total, Math.floor(Number(batch.failed) || 0)));
  return failed > 0 ? `${succeeded}/${total} ok, ${failed} failed` : `${succeeded}/${total} ok`;
}

/**
 * Format an item's version transition `(0.177.3 → 0.177.4)` (or ASCII `->` / `-`).
 * Returns `''` when neither installed nor latest version is known.
 * @param {Record<string, any> | null | undefined} item
 * @returns {string}
 */
export function formatBatchVersionTransition(item) {
  const fromRaw = item?.installedVersion ? sanitizeText(String(item.installedVersion)).trim() : '';
  const toRaw = item?.latestVersion ? sanitizeText(String(item.latestVersion)).trim() : '';
  if (!fromRaw && !toRaw) return '';
  const g = getUiGlyphs();
  return `(${fromRaw || g.dash} ${g.arrowR} ${toRaw || g.dash})`;
}

/**
 * Collect npm allowScripts remediation groups from an individual update result.
 * @param {Record<string, any> | null | undefined} res
 * @param {any[]} blockedInstallScripts
 * @param {any[]} allowScriptsGroups
 */
function collectBlockedScripts(res, blockedInstallScripts, allowScriptsGroups) {
  if (!Array.isArray(res?.blockedInstallScripts) || res.blockedInstallScripts.length === 0) return;
  blockedInstallScripts.push(...res.blockedInstallScripts);
  if (res.allowScriptsRemediation?.canRunInPrefix && res.allowScriptsRemediation.pkgNames?.length) {
    allowScriptsGroups.push({
      ...res.allowScriptsRemediation,
      entries: res.blockedInstallScripts,
      commands: res.allowScriptsRemediation.commands || [],
    });
  }
}

/**
 * Format a single item's conclusion line for the batch summary.
 * @param {{ name: string, verSuffix: string, status: 'ok' | 'failed' | 'cancelled' | 'skipped', code?: number | null, blockedCount?: number }} entry
 * @returns {string}
 */
function formatSummaryEntryLine(entry) {
  const g = getUiGlyphs();
  const verPart = entry.verSuffix ? ` ${entry.verSuffix}` : '';
  if (entry.status === 'ok') {
    const blockedNote =
      entry.blockedCount && entry.blockedCount > 0
        ? ` (${entry.blockedCount} unreviewed script${entry.blockedCount === 1 ? '' : 's'})`
        : '';
    return `  ${icons.check} ${entry.name}${verPart}: ok${blockedNote}`;
  }
  if (entry.status === 'failed') {
    const exitNote = Number.isInteger(entry.code) && entry.code !== 0 ? ` (exit ${entry.code})` : '';
    return `  ${icons.error} ${entry.name}${verPart}: failed${exitNote}`;
  }
  if (entry.status === 'cancelled') {
    return `  ${icons.cancel} ${entry.name}${verPart}: cancelled`;
  }
  return `  ${g.dash} ${entry.name}${verPart}: skipped`;
}

/**
 * Execute sequential host harness updates (and optional repairs) inside a running Log Modal,
 * updating determinate `state.modal.batch` progress and emitting an overall conclusion summary.
 *
 * @param {{
 *   state: Record<string, any>,
 *   items: Array<Record<string, any>>,
 *   guards?: Array<() => boolean>,
 *   updateHostHarness: (item: any, onLine: any, opts?: any) => Promise<any>,
 *   repairHostHarness?: (item: any, onLine: any, opts?: any) => Promise<any>,
 *   render: () => void,
 *   onLine: (line: string, isErr?: boolean, meta?: Record<string, any>) => void,
 *   signal?: AbortSignal | null,
 *   allowRepair?: boolean,
 *   showVersions?: boolean,
 * }} opts
 * @returns {Promise<{ ok: boolean, cancelled?: boolean, blockedInstallScripts: any[], hasBlockedInstallScripts: boolean, allowScriptsGroups: any[] }>}
 */
export async function runBatchHarnessUpdates({
  state,
  items,
  guards: approvals,
  updateHostHarness,
  repairHostHarness,
  render,
  onLine,
  signal,
  allowRepair = false,
  showVersions = true,
}) {
  const list = Array.isArray(items) ? items : [];
  const total = list.length;
  if (total === 0) {
    return {
      ok: true,
      blockedInstallScripts: [],
      hasBlockedInstallScripts: false,
      allowScriptsGroups: [],
    };
  }

  let succeeded = 0;
  let failed = 0;
  /** @type {Array<{ name: string, verSuffix: string, status: 'ok' | 'failed' | 'cancelled' | 'skipped', code?: number | null, blockedCount?: number }>} */
  const results = [];
  const blockedInstallScripts = [];
  const allowScriptsGroups = [];
  const metaLineOpts = { stream: 'meta', final: true };
  // Both the next header and the final summary close the preceding item's stderr.
  const boundaryMeta = () => ({ ...metaLineOpts, previousItemFailed: results.at(-1)?.status === 'failed' });

  const activeModal = state?.modal || null;
  const guards = approvals || list.map(item => approvedUpdateGuard(state, item, render));

  const setBatchState = (current, completed, currentLabel, pct) => {
    if (!activeModal || state?.modal !== activeModal) return;
    activeModal.batch = {
      current,
      total,
      completed,
      succeeded,
      failed,
      currentLabel: sanitizeText(currentLabel || ''),
    };
    activeModal.progressPct = Math.max(0, Math.min(100, Math.round(pct)));
  };

  const emitCancelled = (cancelledIndex, duringItem, activeName = '') => {
    const completed = succeeded + failed;
    setBatchState(Math.min(total, cancelledIndex + 1), completed, 'Cancelled', (completed / total) * 100);
    const skippedCount = Math.max(0, total - completed - (duringItem ? 1 : 0));
    const skippedPart = skippedCount > 0 ? `, ${skippedCount} skipped` : '';
    const header = duringItem
      ? `Cancelled during ${activeName} (${completed}/${total} completed: ${succeeded} ok, ${failed} failed${skippedPart})`
      : `Cancelled after ${completed}/${total} (${succeeded} ok, ${failed} failed${skippedPart})`;
    onLine(`\n=== ${header} ===`, true, metaLineOpts);
    for (const entry of results) {
      onLine(formatSummaryEntryLine(entry), entry.status !== 'ok', metaLineOpts);
    }
    for (let j = cancelledIndex; j < total; j++) {
      const rem = list[j];
      const remName = sanitizeText(String(rem?.name || rem?.id || 'unknown'));
      const remRepair = Boolean(allowRepair && isBatchRepair(rem));
      const verSuffix = showVersions && !remRepair ? formatBatchVersionTransition(rem) : '';
      const status = duringItem && j === cancelledIndex ? 'cancelled' : 'skipped';
      onLine(formatSummaryEntryLine({ name: remName, verSuffix, status }), status === 'cancelled', metaLineOpts);
    }
    render();
    return {
      ok: false,
      cancelled: true,
      blockedInstallScripts,
      hasBlockedInstallScripts: blockedInstallScripts.length > 0,
      allowScriptsGroups,
    };
  };

  setBatchState(1, 0, sanitizeText(String(list[0]?.name || list[0]?.id || '')), 0);
  render();

  // One pre-change snapshot for the whole batch, not one per harness.
  const mutationBatch = { harnessIds: list.map((it) => it.id), result: null };

  for (let i = 0; i < total; i++) {
    if (signal?.aborted) {
      return emitCancelled(i, false);
    }
    const h = list[i];
    const itemName = sanitizeText(String(h?.name || h?.id || 'unknown'));
    const isRepair = Boolean(allowRepair && isBatchRepair(h) && typeof repairHostHarness === 'function');
    const verb = isRepair ? 'Repairing' : 'Updating';
    const verSuffix = showVersions && !isRepair ? formatBatchVersionTransition(h) : '';
    setBatchState(i + 1, i, `${verb} ${itemName}`, (i / total) * 100);
    render();
    onLine(`\n=== [${i + 1}/${total}] ${verb} ${itemName}${verSuffix ? ` ${verSuffix}` : ''} ===`, false, boundaryMeta());

    if (guards[i]()) {
      onLine('The update command, target or warnings changed. Review the remaining items.', true, metaLineOpts);
      return emitCancelled(i, false);
    }
    let r;
    try {
      r = isRepair
        ? await repairHostHarness(h, onLine, { runDoctorAfter: true, signal, mutationBatch, cancelIfChanged: guards[i] })
        : await updateHostHarness(h, onLine, { signal, mutationBatch, cancelIfChanged: guards[i] });
    } catch (err) {
      if (signal?.aborted) {
        return emitCancelled(i, true, itemName);
      }
      const msg = err?.message || String(err);
      // Emit thrown errors on stderr (not meta) so runInModal captures lastErrLine for activity logs.
      onLine(`Error: ${msg}`, true, { stream: 'stderr', final: true });
      r = { ok: false, error: msg };
    }

    if (r?.cancelled || (!r?.ok && signal?.aborted)) {
      return emitCancelled(i, true, itemName);
    }

    collectBlockedScripts(r, blockedInstallScripts, allowScriptsGroups);

    const blockedCount = Array.isArray(r?.blockedInstallScripts) ? r.blockedInstallScripts.length : 0;
    if (r?.ok) {
      succeeded += 1;
      results.push({ name: itemName, verSuffix, status: 'ok', blockedCount });
    } else {
      failed += 1;
      const code = Number.isInteger(r?.code) ? r.code : Number.isInteger(r?.exitCode) ? r.exitCode : null;
      results.push({ name: itemName, verSuffix, status: 'failed', code });
    }

    const completed = succeeded + failed;
    setBatchState(Math.min(total, i + 1), completed, itemName, (completed / total) * 100);
    render();
  }

  setBatchState(total, total, failed === 0 ? 'Done' : `${failed} failed`, 100);
  onLine(`\n=== Summary: ${succeeded}/${total} succeeded, ${failed} failed ===`, failed > 0, boundaryMeta());
  for (const entry of results) {
    onLine(formatSummaryEntryLine(entry), entry.status !== 'ok', metaLineOpts);
  }
  render();

  return {
    ok: failed === 0,
    blockedInstallScripts,
    hasBlockedInstallScripts: blockedInstallScripts.length > 0,
    allowScriptsGroups,
  };
}

// A local postinstall needs its own prompt. Update Selected keeps the normal update path.
export function isBatchRepair(h) {
  return Boolean(h?.health === 'needs-repair' && h.repairAction?.cmd && !h.repairAction.localNpmRepair);
}
