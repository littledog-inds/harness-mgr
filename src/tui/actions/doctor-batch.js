// TUI action controller: doctor-batch (#687)
// Handles Doctor multi-select (`Space`, `S`/`Ctrl+A`, `g`), grouped single-backup batch execution (`f` and `F`),
// and work-safe offline diagnostic bundle export (`E`).

import { activeKey } from '../../keybindings.js';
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
  redactDoctorText,
} from '../../doctor-fixers.js';
import { isTrustedStaleLockPath, runDoctorDiagnostics } from '../../doctor.js';
import { readErrorJournal } from '../../error-journal.js';
import { getDoctorDisplayItems, getRawDoctorItems } from '../doctor-shared.js';
import {
  clearDoctorBatchSelection,
  countDoctorBatchSelected,
  getSelectedDoctorBatchItems,
  isLocalNpmRepairItem,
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
import { getOrderedTabFilters } from '../state.js';

export function createTuiPostDiagnosticsRunner(state, services, signal = null) {
  return async () => {
    if (signal?.aborted) return null;
    const scanOpts = signal ? { signal } : {};
    const freshHost = typeof services.scanHostHarnesses === 'function' ? await services.scanHostHarnesses(scanOpts) : null;
    if (signal?.aborted) return null;
    const harnesses = freshHost?.harnesses || state.harnesses || [];
    const artifacts = freshHost?.artifacts || state.artifacts || [];
    if (typeof services.attachDiskFootprints === 'function') {
      await services.attachDiskFootprints(harnesses, scanOpts);
      if (signal?.aborted) return null;
    }
    const ecosystem =
      typeof services.scanEcosystem === 'function'
        ? await services.scanEcosystem({ installedHarnesses: harnesses, cwd: process.cwd(), probeLspVersions: false, ...scanOpts })
        : state.ecosystem || {};
    if (signal?.aborted) return null;
    const diagOpts = {
      harnesses,
      artifacts,
      ecosystem,
      desktopInfo: state.desktopInfo,
      detectDesktopApps: state.detectDesktopApps,
      keepLatestOldBackup: state.config?.keepLatestOldBackup !== false,
      cwd: process.cwd(),
      ...scanOpts,
    };
    if (typeof services.runDoctorDiagnostics === 'function') {
      return await services.runDoctorDiagnostics(diagOpts);
    }
    const { runDoctorDiagnosticsAsync } = await import('../../doctor-worker.js');
    return await runDoctorDiagnosticsAsync(diagOpts);
  };
}

const FILE_DELETING_DOCTOR_PLAN_KINDS = new Set([
  'cache-bloat',
  'artifact',
  'stale-lock',
  'state-bloat',
  'duplicate',
  'skill-duplicate',
  'hm-shadowed',
]);

/**
 * Returns true if a planned Doctor fix will delete files or directories on disk,
 * regardless of whether the plan is Tier 1 (`safe-auto`) or Tier 2 (`confirm-with-diff`).
 *
 * @param {any} plan
 * @returns {boolean}
 */
export function doesDoctorPlanDeleteFiles(plan) {
  if (!plan || typeof plan !== 'object') return false;
  if (plan.status && plan.status !== 'planned') return false;
  if (plan.deletesFiles === true || plan.destructive === true) return true;
  if (Array.isArray(plan.deletePaths) && plan.deletePaths.length > 0) return true;
  if (Array.isArray(plan.artifacts) && plan.artifacts.length > 0) return true;
  if (Array.isArray(plan.cacheDirs) && plan.cacheDirs.length > 0) return true;
  if (Array.isArray(plan.prunableEntries) && plan.prunableEntries.length > 0) return true;
  return typeof plan.kind === 'string' && FILE_DELETING_DOCTOR_PLAN_KINDS.has(plan.kind);
}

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
    onLine('Creating pre-mutation backup (#259)...', false, { stream: 'meta' });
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
      for (const [index, plan] of planned.entries()) {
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
        onLine(`Applying ${index + 1}/${planned.length} [${plan.kind}] ${plan.summary || plan.title}`, false, { stream: 'meta' });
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
        for (const warning of Array.isArray(r.warnings) ? r.warnings : []) {
          onLine(`  ! ${sanitizeText(redactDoctorText(warning))}`, true);
        }
      }
    } catch (err) {
      await flushTuiDoctorFixesOnError(appliedPairs, { harnesses: state.harnesses, cwd: opts.cwd || process.cwd() });
      throw err;
    }
    if (appliedPairs.length > 0) {
      onLine('Checking Doctor fixes...', false, { stream: 'meta' });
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
  }, opts.refreshOnDismiss ? { invalidates: { buckets: ['harnesses', 'utilities', 'desktopApps', 'ecosystem'] } } : {});
  if (abortedBackupError) {
    setNotice('error', `Aborted batch fix: pre-mutation backup failed (${abortedBackupError})`);
    render();
    return;
  }
  clearDoctorBatchSelection(state);
  if (!opts.refreshOnDismiss) await refreshAfterMutation();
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
    'Eligible files share 1 pre-mutation backup (#259). Other fixes use their own safeguards.',
    '',
    ...previewBody,
    ...(tier1Plans.length > maxTier1Preview ? [theme.muted(`... and ${tier1Plans.length - maxTier1Preview} more Tier 1 safe auto-fix(es)`)] : []),
  ];
}

const NPM_REPAIR_NOTE = 'Confirm npm postinstall individually on the Doctor finding.';

// Both [f] and [F] apply exactly the plans shown in the preview.
function confirmPlannedDoctorBatch(ctx, bundle, opts, notes = []) {
  const { state, core: { render, setNotice } } = ctx;
  const planned = bundle.planned.filter((p) => !p.localNpmRepair);
  if (planned.length !== bundle.planned.length) {
    notes = [...notes, NPM_REPAIR_NOTE];
  }
  const planFailedPairs = (bundle.failed || []).map((p) => ({ plan: p, result: p }));
  if (planned.length === 0) {
    if (planFailedPairs.length > 0) {
      maybeOpenTuiDoctorBatchSummary(null, buildTuiDoctorBatchOutcome(planFailedPairs, null, 0, state), ctx);
    } else {
      setNotice('info', notes.join(' ') || (opts.group === 'all'
        ? 'No Doctor fixes available'
        : 'No automated fixes planned for selected items'));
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
    lines: [...notes, ...buildDoctorBatchConfirmLines(planned)],
    onConfirm: () => runConfirmedDoctorBatchModal(ctx, planned, planFailedPairs, opts),
  };
  render();
}

/**
 * Resolve grouped edits and manual downgrades before offering either scope.
 * @param {{state: any, core: any, services: any, actions?: any}} ctx
 * @param {(bundle: Pick<Awaited<ReturnType<typeof planDoctorFixes>>, 'tier1' | 'failed'>, notes: string[]) => void} confirmSafe
 */
export async function reviewDoctorFixAll(ctx, confirmSafe) {
  const { state, core } = ctx;
  const diagnostics = state.doctorDiagnostics;
  const items = getRawDoctorItems(state);
  const candidates = items.filter((item) => item?.kind !== 'hm-shadowed' && !isLocalNpmRepairItem(item));
  const bundle = await planDoctorFixes({ ...diagnostics, items: candidates }, {
    cwd: process.cwd(),
    isTrustedStaleLockPath,
  });
  // A single skipped MCP file can represent several manual findings.
  const manual = bundle.skipped.reduce((count, p) =>
    count + (p.fixTier === FIX_TIERS.MANUAL_GUIDED ? p.items?.length || 1 : 0), 0);
  const manualNote = `${manual} manual-guided: cannot safely auto-fix. Review individually.`;
  const notes = manual ? [manualNote] : [];
  if (items.some(isLocalNpmRepairItem)) notes.push(NPM_REPAIR_NOTE);
  if (items.some((item) => item?.kind === 'hm-shadowed')) {
    notes.push('Multiple hm installs: choose which install to keep separately.');
  }
  if (bundle.failed.length) notes.push(`Doctor could not plan ${bundle.failed.length} fix(es).`);
  if (!bundle.planned.length) {
    const skipped = bundle.skipped.find((p) => p.fixTier !== FIX_TIERS.MANUAL_GUIDED && p.status === 'skipped' && p.reason);
    if (skipped) notes.push(sanitizeText(redactDoctorText(skipped.reason)));
  }
  const reviewAll = () => confirmPlannedDoctorBatch(ctx, bundle, { group: 'all', refreshOnDismiss: true }, notes);
  if (!bundle.tier1.length) return reviewAll();
  const reviewSafe = () => confirmSafe({
    tier1: bundle.tier1,
    failed: bundle.failed.filter((p) => p.fixTier !== FIX_TIERS.CONFIRM_WITH_DIFF),
  }, notes);
  if (!bundle.tier2.length) return reviewSafe();

  state.actionMenu = {
    title: 'Fix all Doctor findings',
    subtitle: manual ? manualNote : '0 manual-guided findings',
    selected: 0,
    actions: [
      {
        label: `Safe-auto only (${bundle.tier1.length})`,
        run: reviewSafe,
      },
      { label: `All fixable (${bundle.planned.length}) - review diffs`, run: reviewAll },
    ],
  };
  core.render();
}

/**
 * TUI Doctor batch & offline-export action controller.
 *
 * @param {{ state: any, runtime: any, services: any, core: any, actions: Record<string, any> }} ctx
 */
export function createDoctorBatchActions(ctx) {
  const { state, core } = ctx;
  const { setNotice, getActiveItem, render, resetTabSelection } = core;

  const fixKey = () => activeKey(state, 'doctor', 'f');

  function toggleDoctorBatchSelectCurrent() {
    const item = getActiveItem('doctor');
    if (!item) return false;
    const res = toggleDoctorBatchItem(state, item);
    if (!res.selectable) {
      setNotice(
        'info',
        item.kind === 'hm-shadowed'
          ? `Multiple hm installs require choosing which install to keep; press [${fixKey()}] directly on this item`
          : 'Selected item is manual-guided (not auto-fixable); press [Enter] -> Ask Agent'
      );
      render();
      return false;
    }
    state.statusMessage = res.selected
      ? `Selected ${res.count} Doctor fix(es) — press [${fixKey()}] to apply batch`
      : res.count > 0
        ? `${res.count} Doctor fix(es) selected`
        : 'Doctor batch selection cleared';
    render();
    return true;
  }

  function toggleDoctorBatchSelectAllFixable() {
    const res = toggleDoctorSelectAllFixable(state, getDoctorDisplayItems(state));
    if (res.fixableCount === 0) {
      setNotice('info', 'No fixable Doctor items available to select');
      render();
      return false;
    }
    setNotice(
      'info',
      res.allSelected
        ? 'Cleared fixable Doctor selection'
        : `Selected all ${res.totalCount} fixable Doctor item(s) — press [${fixKey()}] to apply batch`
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
              : `Selected ${res.count} fixable item(s) in "${grp.label}" — press [${fixKey()}] to execute batch`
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
      subtitle: `Pick a tier or category, then press [${fixKey()}] to apply under 1 backup`,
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
          ? `Multiple hm installs cannot run in a batch; press [${fixKey()}] directly on the hm-shadowed item to choose which install to keep`
          : 'No fixable Doctor items selected'
      );
      render();
      return;
    }
    const bundle = await planDoctorFixes({ ...state.doctorDiagnostics, items: selectedItems }, {
      cwd: opts.cwd || process.cwd(),
      isTrustedStaleLockPath,
    });
    confirmPlannedDoctorBatch(ctx, bundle, opts);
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
