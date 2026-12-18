// TUI action controller: doctor-batch (#687)
// Handles Doctor multi-select (`Space`, `a`, `g`), grouped single-backup batch execution (`f`),
// and work-safe offline diagnostic bundle export (`E`).

import { setNavigationStatus } from '../navigation-status.js';
import path from 'node:path';
import { getIconMode, icons, sanitizeText, theme } from '../../ansi.js';
import { getAppVersion } from '../../app-version.js';
import { lstatSafe } from '../../fs-safe.js';
import { getConfigDir } from '../../platform.js';
import {
  DOCTOR_FIX_GROUPS,
  createSingleBackupDoctorBatch,
  filterDoctorItemsByGroup,
} from '../../doctor-batch.js';
import {
  buildOfflineDoctorBundle,
  formatOfflineDoctorBundleMarkdown,
  writeOfflineDoctorBundle,
} from '../../doctor-bundle.js';
import {
  FIX_TIERS,
  applyDoctorFix,
  finalizeDoctorFixBatch,
  getFixTierBadge,
  getItemFixTier,
  planDoctorFixes,
} from '../../doctor-fixers.js';
import { isTrustedStaleLockPath, runDoctorDiagnostics } from '../../doctor.js';
import { readErrorJournal } from '../../error-journal.js';
import { createTuiPostDiagnosticsRunner, doesDoctorPlanDeleteFiles } from './doctor-fixes.js';
import {
  clearDoctorBatchSelection,
  countDoctorBatchSelected,
  getSelectedDoctorBatchItems,
  selectDoctorBatchGroup,
  toggleDoctorBatchItem,
  toggleDoctorSelectAllFixable,
} from '../doctor-batch.js';
import {
  buildTuiDoctorBatchOutcome,
  finalizeAndStreamTuiDoctorBatch,
  flushTuiDoctorFixesOnError,
  maybeOpenTuiDoctorBatchSummary,
} from '../doctor-verify.js';
import { getDoctorDisplayItems } from '../doctor.js';
import { getOrderedTabFilters } from '../state.js';

function defaultExportFileName(format) {
  const stamp = new Date().toISOString().slice(0, 10);
  return `hm-doctor-bundle-${stamp}.${format === 'md' ? 'md' : 'json'}`;
}

async function runConfirmedDoctorBatchModal(ctx, planned, planFailedPairs, opts) {
  const { state, services, core } = ctx;
  const { setNotice, render, runInModal, refreshAll, invalidateInventory = () => {} } = core;
  const refreshAfterMutation = core.refreshAfterMutation || (() => refreshAll(false));
  const okMark = getIconMode() === 'ascii' ? '+' : icons.check;
  const errMark = getIconMode() === 'ascii' ? 'x' : icons.error;

  if (services.authorizeMutation?.('apply selected Doctor fixes') === false) return;
  invalidateInventory({ buckets: ['ecosystem'] });

  let batchVerify = null;
  let batchOutcome = { failurePackets: [], batchSummary: null };
  let abortedBackupError = null;
  const beforeErrorKeys = new Set(
    (state.doctorDiagnostics?.items || []).filter((it) => it?.severity === 'error' && it.key).map((it) => it.key)
  );
  await runInModal(`Applying ${planned.length} selected Doctor fix(es)`, async (onLine, signal) => {
    onLine('Creating pre-mutation backup (#259)...', false);
    const batchBackup = await createSingleBackupDoctorBatch(planned, {
      group: opts.group || 'selected',
      cwd: opts.cwd || process.cwd(),
      signal,
      ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
      ...(opts.configDir ? { configDir: opts.configDir } : {}),
      ...(opts.backupDir ? { backupDir: opts.backupDir } : {}),
      ...(typeof opts.createBackup === 'function'
        ? { createBackup: opts.createBackup }
        : typeof services.createBackup === 'function'
          ? { createBackup: services.createBackup }
          : {}),
    });
    if (signal?.aborted) {
      return { ok: false, cancelled: true };
    }
    if (!batchBackup.ok) {
      abortedBackupError = batchBackup.error || 'unknown error';
      onLine(`Aborted batch fix: pre-mutation backup failed (${abortedBackupError})`, true);
      return { ok: false, error: abortedBackupError };
    }
    if (batchBackup.backupId) onLine(`Pre-mutation backup created: ${batchBackup.backupId}`, false);
    let allOk = planFailedPairs.length === 0;
    let appliedCount = 0;
    const appliedPairs = [];
    const failedPairs = [...planFailedPairs];
    try {
      for (const plan of planned) {
        if (signal?.aborted) {
          if (appliedPairs.length > 0) {
            await finalizeDoctorFixBatch(appliedPairs, {
              harnesses: state.harnesses,
              cwd: opts.cwd || process.cwd(),
              offline: true,
              skipPostVerify: true,
              source: 'tui',
            });
          }
          return { ok: false, cancelled: true };
        }
        onLine(`[${plan.kind}] ${plan.summary || plan.title}`, false);
        const t0 = Date.now();
        const r = await applyDoctorFix(plan, {
          cwd: opts.cwd || process.cwd(),
          signal,
          onLine,
          isTrustedStaleLockPath,
          batches: batchBackup.batches,
          deferPostVerify: true,
          source: 'tui',
          beforeErrorKeys,
          ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
          ...(opts.configDir ? { configDir: opts.configDir } : {}),
          ...(opts.backupDir ? { backupDir: opts.backupDir } : {}),
        });
        if (r.backupId) batchBackup.batches?.keepSnapshotIds?.add?.(r.backupId);
        if (r.ok && r.status === 'applied') {
          appliedCount++;
          appliedPairs.push({ plan, result: r, startedAt: t0, durationMs: Math.max(0, Date.now() - t0) });
          if (r.message) onLine(`  ${okMark} ${r.message}`, false);
        } else if (!r.ok) {
          allOk = false;
          if (r.status !== 'cancelled') failedPairs.push({ plan, result: r });
          onLine(`  ${errMark} ${r.error || 'Failed'}`, true);
        }
      }
    } catch (err) {
      await flushTuiDoctorFixesOnError(appliedPairs, { harnesses: state.harnesses, cwd: opts.cwd || process.cwd() });
      throw err;
    }
    if (appliedPairs.length > 0) {
      batchVerify = await finalizeAndStreamTuiDoctorBatch(appliedPairs, onLine, {
        harnesses: state.harnesses,
        cwd: opts.cwd || process.cwd(),
        configOffline: Boolean(state.config?.offlineMode),
        beforeErrorKeys,
        runPostDiagnostics: createTuiPostDiagnosticsRunner(state, services, signal),
        source: 'tui',
        signal,
      });
      if (batchVerify && batchVerify.ok === false) allOk = false;
    }
    batchOutcome = buildTuiDoctorBatchOutcome(failedPairs, batchVerify, appliedCount, state);
    onLine(`\nCompleted: ${appliedCount}/${planned.length} applied under backup ${batchBackup.backupId || 'none'}.`, !allOk);
    return {
      ok: allOk,
      backupId: batchBackup.backupId,
      doctorFixFailures: batchOutcome.failurePackets,
      doctorFixBatchSummary: batchOutcome.batchSummary,
    };
  });
  if (abortedBackupError) {
    setNotice('error', `Aborted batch fix: pre-mutation backup failed (${abortedBackupError})`);
    render();
    return;
  }
  clearDoctorBatchSelection(state);
  await refreshAfterMutation();
  maybeOpenTuiDoctorBatchSummary(batchVerify, batchOutcome, ctx);
}

function exportDoctorBundleImpl(ctx, opts = {}) {
  const { state, services, core } = ctx;
  const { setNotice, render } = core;
  const format = opts.format === 'md' ? 'md' : 'json';
  const cwd = opts.cwd || process.cwd();
  const defaultDir = path.join(opts.configDir || getConfigDir(), 'exports');
  const outputPath = opts.outputPath || path.join(defaultDir, defaultExportFileName(format));

  if (!opts.previewOnly) {
    if (services?.authorizeMutation?.('export a diagnostic bundle') === false) {
      return { ok: false, cancelled: true, code: 'UNAUTHORIZED' };
    }
    if (!opts.overwrite && lstatSafe(outputPath)) {
      state.confirm = {
        title: 'Overwrite Existing Diagnostic Bundle?',
        destructive: true,
        selected: 1,
        lines: [
          `File already exists: ${sanitizeText(outputPath)}`,
          '',
          'Overwrite this file with a newly exported redacted bundle?',
        ],
        onConfirm: () => exportDoctorBundleImpl(ctx, { ...opts, outputPath, overwrite: true }),
      };
      render();
      return { ok: false, pendingConfirm: true, code: 'FILE_EXISTS', path: outputPath };
    }
  }
  const diag =
    state.doctorDiagnostics ||
    runDoctorDiagnostics({
      harnesses: state.harnesses,
      artifacts: state.artifacts,
      ecosystem: state.ecosystem,
      desktopInfo: state.desktopInfo,
      detectDesktopApps: state.detectDesktopApps,
      utilities: state.utilities,
    });
  const journal = Array.isArray(opts.errorEntries)
    ? { ok: true, entries: opts.errorEntries }
    : readErrorJournal(opts.configDir ? { configDir: opts.configDir } : {});

  const built = buildOfflineDoctorBundle({
    diagnostics: diag,
    harnesses: state.harnesses || [],
    nativeDoctors: Array.isArray(opts.nativeDoctors) ? opts.nativeDoctors : [],
    liveProbes: diag?.liveProbes || null,
    errorEntries: journal.ok ? journal.entries : [],
    appVersion: state.appVersion || getAppVersion(),
    cwd,
    ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
    ...(opts.username !== undefined ? { username: opts.username } : {}),
    ...(opts.hostname !== undefined ? { hostname: opts.hostname } : {}),
    ...(opts.workRepoNames ? { workRepoNames: opts.workRepoNames } : {}),
    ...(opts.workOrgNames ? { workOrgNames: opts.workOrgNames } : {}),
  });

  if (opts.previewOnly) {
    const md = formatOfflineDoctorBundleMarkdown(built.bundle, built.ctx);
    state.textModal = {
      title: 'Work-Safe Offline Bundle Preview',
      subtitle: md.redactionSelfCheck.summary,
      url: null,
      scrollOffset: 0,
      lines: md.markdownText.split(/\r?\n/),
    };
    render();
    return { ok: md.redactionSelfCheck.passed, redactionSelfCheck: md.redactionSelfCheck };
  }

  let content = built.jsonText;
  let selfCheck = built.redactionSelfCheck;
  if (format === 'md') {
    const md = formatOfflineDoctorBundleMarkdown(built.bundle, built.ctx);
    content = md.markdownText;
    selfCheck = md.redactionSelfCheck;
  }

  const written = writeOfflineDoctorBundle(outputPath, content, selfCheck);
  if (!written.ok) {
    setNotice('error', written.error || 'Failed to export work-safe diagnostic bundle');
    render();
    return written;
  }
  setNotice('ok', `Exported ${path.basename(written.path || outputPath)} (0600) — ${selfCheck.summary}`);
  render();
  return { ...written, format, redactionSelfCheck: selfCheck };
}

function buildDoctorBatchConfirmLines(planned) {
  const bullet = getIconMode() === 'ascii' ? '-' : '•';
  // Always display EVERY Tier 2 (confirm-with-diff) plan and its full redacted diff first so
  // no Tier 2 mutation can ever be hidden behind truncation; cap only Tier 1 summary lines.
  const tier2Plans = planned.filter((p) => p.fixTier === FIX_TIERS.CONFIRM_WITH_DIFF);
  const tier1Plans = planned.filter((p) => p.fixTier !== FIX_TIERS.CONFIRM_WITH_DIFF);
  const previewBody = [];
  for (const p of tier2Plans) {
    previewBody.push(`${bullet} ${getFixTierBadge(p.fixTier || getItemFixTier(p))} [${p.kind}] ${sanitizeText(p.summary || p.title || '')}`);
    if (p.diffText) {
      for (const dl of String(p.diffText).split('\n')) {
        const clean = sanitizeText(dl);
        previewBody.push(`  ${clean.startsWith('+') && !clean.startsWith('+++') ? theme.ok(clean) : clean.startsWith('-') && !clean.startsWith('---') ? theme.err(clean) : theme.muted(clean)}`);
      }
    } else if (Array.isArray(p.previewLines)) {
      for (const pl of p.previewLines) previewBody.push(`  ${theme.subtle(sanitizeText(pl))}`);
    }
  }
  const maxTier1Preview = 12;
  for (const p of tier1Plans.slice(0, maxTier1Preview)) {
    previewBody.push(`${bullet} ${getFixTierBadge(p.fixTier || getItemFixTier(p))} [${p.kind}] ${sanitizeText(p.summary || p.title || '')}`);
  }
  return [
    'All selected fixes execute under 1 confirmation and 1 pre-mutation backup (#259):',
    '',
    ...previewBody,
    ...(tier1Plans.length > maxTier1Preview ? [theme.muted(`... and ${tier1Plans.length - maxTier1Preview} more Tier 1 safe auto-fix(es)`)] : []),
  ];
}

/**
 * TUI Doctor batch & offline-export action controller.
 *
 * @param {{ state: any, runtime: any, services: any, core: any, actions: Record<string, any> }} ctx
 */
export function createDoctorBatchActions(ctx) {
  const { state, core, actions } = ctx;
  const { setNotice, getActiveItem, render, resetTabSelection } = core;

  function toggleDoctorBatchSelectCurrent() {
    const item = getActiveItem('doctor');
    if (!item) return false;
    const res = toggleDoctorBatchItem(state, item);
    if (!res.selectable) {
      setNotice(
        'info',
        item.kind === 'hm-shadowed'
          ? 'Multiple hm installs require choosing which install to keep; press [f] directly on this item'
          : 'Selected item is manual-guided (not auto-fixable); press [Enter] -> Ask Agent'
      );
      render();
      return false;
    }
    state.statusMessage = res.selected
      ? `Selected ${res.count} Doctor fix(es) — press [f] to apply batch`
      : res.count > 0
        ? `${res.count} Doctor fix(es) selected`
        : 'Doctor batch selection cleared';
    render();
    return true;
  }

  function toggleDoctorBatchSelectAllFixable() {
    const cur = getActiveItem('doctor');
    const inBatch = countDoctorBatchSelected(state) > 0;
    // Preserve `[a] ask agent` on a manual-guided item when not already in batch-selection mode,
    // matching the footer verb (`a ask agent`) and #280 Tier-3 handoff UX.
    if (!inBatch && cur && cur.fixTier === FIX_TIERS.MANUAL_GUIDED && typeof actions.askAgentForDoctorItem === 'function') {
      actions.askAgentForDoctorItem(cur);
      return true;
    }
    const visible = getDoctorDisplayItems(state);
    const res = toggleDoctorSelectAllFixable(state, visible);
    if (res.fixableCount === 0) {
      if (cur && typeof actions.askAgentForDoctorItem === 'function') {
        actions.askAgentForDoctorItem(cur);
        return true;
      }
      setNotice('info', 'No fixable Doctor items available to select');
      render();
      return false;
    }
    setNotice(
      'info',
      res.allSelected
        ? 'Cleared fixable Doctor selection'
        : `Selected all ${res.totalCount} fixable Doctor item(s) — press [f] to apply batch`
    );
    render();
    return true;
  }

  function openDoctorBatchGroupPicker() {
    const allItems = Array.isArray(state.doctorDiagnostics?.items)
      ? state.doctorDiagnostics.items
      : getDoctorDisplayItems(state);
    /** @type {Array<{ label: string, hint: string, run: () => void }>} */
    const menuActions = DOCTOR_FIX_GROUPS.map((grp) => {
      const cnt = filterDoctorItemsByGroup(allItems, grp.id, { fixableOnly: true }).length;
      return {
        label: `${grp.label} (${cnt} fixable)`,
        hint: grp.id,
        run: () => {
          const res = selectDoctorBatchGroup(state, grp.id, allItems);
          setNotice(
            'info',
            res.count === 0
              ? `No fixable Doctor items matched "${grp.label}"`
              : `Selected ${res.count} fixable item(s) in "${grp.label}" — press [f] to execute batch`
          );
          render();
        },
      };
    });
    if (countDoctorBatchSelected(state) > 0) {
      menuActions.push({
        label: 'Clear batch selection',
        hint: '[Esc]',
        run: () => {
          clearDoctorBatchSelection(state);
          setNotice('info', 'Cleared Doctor batch selection');
          render();
        },
      });
    }
    menuActions.push({
      label: 'Cycle Doctor category filter',
      hint: 'filter',
      run: () => {
        const filterDefs = getOrderedTabFilters('doctor', state);
        if (filterDefs.length <= 1) return;
        const curIdx = filterDefs.findIndex((f) => f.id === (state.tabFilter?.doctor || 'all'));
        const nextFilter = filterDefs[(curIdx + 1) % filterDefs.length];
        state.tabFilter.doctor = nextFilter.id;
        resetTabSelection?.('doctor');
        state.inspectorScroll = 0;
        setNavigationStatus(state, `Filter: ${nextFilter.label}`);
        render();
      },
    });
    state.actionMenu = {
      title: 'Select Doctor Fix Group',
      subtitle: 'Pick a tier or category, then press [f] to apply under 1 backup',
      selected: 0,
      actions: menuActions,
    };
    render();
  }

  async function confirmApplySelectedDoctorBatch(itemsOverride = null, opts = {}) {
    const rawSelected = Array.isArray(itemsOverride) ? itemsOverride : getSelectedDoctorBatchItems(state);
    const selectedItems = rawSelected.filter((it) => it && it.kind !== 'hm-shadowed');
    if (selectedItems.length === 0) {
      setNotice(
        'info',
        rawSelected.some((it) => it?.kind === 'hm-shadowed')
          ? 'Multiple hm installs cannot run in a batch; press [f] directly on the hm-shadowed item to choose which install to keep'
          : 'No fixable Doctor items selected'
      );
      render();
      return;
    }
    const bundle = await planDoctorFixes({ ...state.doctorDiagnostics, items: selectedItems }, {
      cwd: opts.cwd || process.cwd(),
      isTrustedStaleLockPath,
    });
    const planned = bundle.planned || [];
    const planFailedPairs = (bundle.failed || []).map((p) => ({ plan: p, result: p }));
    if (planned.length === 0) {
      if (planFailedPairs.length > 0) {
        maybeOpenTuiDoctorBatchSummary(null, buildTuiDoctorBatchOutcome(planFailedPairs, null, 0, state), ctx);
      } else {
        setNotice('info', 'No automated fixes planned for selected items');
        render();
      }
      return;
    }

    const isDestructive =
      planned.some((p) => p.fixTier === FIX_TIERS.CONFIRM_WITH_DIFF) || planned.some((p) => doesDoctorPlanDeleteFiles(p));
    state.confirm = {
      title: `Apply ${planned.length} Selected Doctor Fix(es)`,
      destructive: isDestructive,
      selected: isDestructive ? 1 : 0,
      lines: buildDoctorBatchConfirmLines(planned),
      onConfirm: () => runConfirmedDoctorBatchModal(ctx, planned, planFailedPairs, opts),
    };
    render();
  }

  const exportDoctorBundleAction = (opts = {}) => exportDoctorBundleImpl(ctx, opts);

  function openDoctorExportBundleMenu(opts = {}) {
    state.actionMenu = {
      title: 'Export Work-Safe Offline Bundle',
      subtitle: 'Strictly redacted (0 secrets, usernames, hostnames, or work repo names)',
      selected: 0,
      actions: [
        { label: `Export JSON bundle (${defaultExportFileName('json')})`, hint: '.json', run: () => exportDoctorBundleAction({ ...opts, format: 'json' }) },
        { label: `Export Markdown bundle (${defaultExportFileName('md')})`, hint: '.md', run: () => exportDoctorBundleAction({ ...opts, format: 'md' }) },
        { label: 'Preview redacted bundle & self-check', hint: 'read-only', run: () => exportDoctorBundleAction({ ...opts, previewOnly: true }) },
      ],
    };
    render();
  }

  return {
    toggleDoctorBatchSelectCurrent,
    toggleDoctorBatchSelectAllFixable,
    openDoctorBatchGroupPicker,
    confirmApplySelectedDoctorBatch,
    exportDoctorBundleAction,
    openDoctorExportBundleMenu,
  };
}
