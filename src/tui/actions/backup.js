// TUI action controller: backup

import path from 'node:path';
import { normalizeFsPath } from '../../platform.js';
import { createBackupModalState, getFilteredSnapshots, getVisibleBackupFiles } from '../backup.js';
import { createBackupExplorerActions } from './backup-explorer.js';
import { c, theme, sanitizeText, setIconMode, setTheme } from '../../ansi.js';
import { reloadCustomThemes } from '../../themes.js';
import { DEFAULT_CONFIG, getConfigPath } from '../../config.js';
import { applyConfigPinsAndIgnores } from '../state.js';
import { recordTuiActivity } from './activity.js';
import { createExtraBackupActions } from './backup-extra.js';

function applyBackupListResult(bm, listed) {
  if (!bm) return;
  bm.snapshots = Array.isArray(listed?.snapshots) ? listed.snapshots : [];
  bm.totalBlobBytes = listed?.totalBlobBytes || 0;
  bm.storeError = listed?.ok === false ? (listed.error || 'Unable to read backup store') : null;
  bm.scanErrors = Array.isArray(listed?.scanErrors) ? listed.scanErrors : [];
  bm.selectedSnap = bm.snapshots.length > 0 ? Math.max(0, Math.min(bm.selectedSnap || 0, bm.snapshots.length - 1)) : 0;
}

/**
 * Backup snapshot list, files, diff, create, and restore.
 * @param {{ state: any, runtime: any, services: any, core: any, actions: Record<string, any> }} ctx Shared TUI context; `actions` is the late-bound aggregate of every action controller.
 */
export function createBackupActions(ctx) {
  const { state, runtime, services, core, actions } = ctx;
  const {
    loadConfig,
    resolveIconMode,
    listBackupSnapshots,
    getBackupSnapshot,
    createBackupSnapshot,
    diffBackupSnapshot,
    restoreBackupSnapshot,
  } = services;
  const {
    applyMouseMode,
    applyNoColorMode,
    applyOscProgressMode,
    applyNetworkTimeoutConfig,
    applyOfflineModeConfig,
    applyUseGithubTokenConfig,
    resetFrameBuffer,
    setNotice,
    beginBusy,
    endBusy,
    applyConfigState,
    render,
    refreshAll,
    isBackupRestoreActive,
    trackActiveBackupRestore,
    invalidateInventory = () => {},
  } = core;
  // Post-restore (#266): rescan the local host only; a restore never changes upstream versions.
  const refreshAfterMutation = core.refreshAfterMutation || (() => refreshAll(false));

  let backupListReqId = 0;
  let backupFilesReqId = 0;
  let backupDiffReqId = 0;

  function openBackupsModal() {
    state.filtering = false;
    state.detailPopup = null;
    const reqId = ++backupListReqId;
    if (typeof listBackupSnapshots !== 'function') {
      state.backupModal = createBackupModalState({ snapshots: [], totalBlobBytes: 0, autoBackupEnabled: state.config?.autoBackupEnabled, autoBackupScope: services.currentBackupScope?.() });
      render();
      return;
    }
    const maybeRes = listBackupSnapshots();
    if (maybeRes && typeof maybeRes.then === 'function') {
      const bm = createBackupModalState({
        loading: true,
        autoBackupEnabled: state.config?.autoBackupEnabled, autoBackupScope: services.currentBackupScope?.(),
      });
      state.backupModal = bm;
      render();
      maybeRes
        .then((listed) => {
          if (runtime.exited || reqId !== backupListReqId || state.backupModal !== bm) return;
          applyBackupListResult(bm, listed);
          bm.loading = false;
          if (listed?.ok === false) {
            setNotice('warn', `Backup store unreadable: ${listed.error || 'read error'}`);
          } else if (Array.isArray(listed?.scanErrors) && listed.scanErrors.length > 0) {
            setNotice('warn', `Backup store has ${listed.scanErrors.length} unreadable manifest(s)`);
          }
          render();
          explorer.hydrateTimelineDeltas(bm);
          explorer.loadSnapshotPreview(bm);
        })
        .catch((err) => {
          if (runtime.exited || reqId !== backupListReqId || state.backupModal !== bm) return;
          bm.loading = false;
          bm.storeError = err?.message || String(err);
          setNotice('warn', `Backup store unreadable: ${bm.storeError}`);
          render();
        });
      return;
    }
    state.backupModal = createBackupModalState({
      autoBackupEnabled: state.config?.autoBackupEnabled, autoBackupScope: services.currentBackupScope?.(),
      snapshots: maybeRes?.snapshots || [],
      totalBlobBytes: maybeRes?.totalBlobBytes || 0,
      storeError: maybeRes?.ok === false ? (maybeRes.error || 'Unable to read backup store') : null,
      scanErrors: Array.isArray(maybeRes?.scanErrors) ? maybeRes.scanErrors : [],
    });
    if (maybeRes?.ok === false) {
      setNotice('warn', `Backup store unreadable: ${maybeRes.error || 'read error'}`);
    } else if (Array.isArray(maybeRes?.scanErrors) && maybeRes.scanErrors.length > 0) {
      setNotice('warn', `Backup store has ${maybeRes.scanErrors.length} unreadable manifest(s)`);
    }
    render();
    explorer.hydrateTimelineDeltas(state.backupModal);
    explorer.loadSnapshotPreview(state.backupModal);
  }

  async function refreshBackupModalSnapshots(bm) {
    if (!bm || typeof listBackupSnapshots !== 'function') return;
    const reqId = ++backupListReqId;
    try {
      const listed = await Promise.resolve(listBackupSnapshots());
      if (runtime.exited || reqId !== backupListReqId || state.backupModal !== bm) return;
      applyBackupListResult(bm, listed);
      bm.loading = false;
    } catch (err) {
      if (runtime.exited || reqId !== backupListReqId || state.backupModal !== bm) return;
      bm.loading = false;
      bm.storeError = err?.message || String(err);
    }
  }

  async function toggleBackupPinAction(bm) {
    const snap = getFilteredSnapshots(bm)[bm?.selectedSnap || 0];
    if (!snap?.id || typeof services.setBackupSnapshotPinned !== 'function') return;
    let res;
    try {
      res = await services.setBackupSnapshotPinned(snap.id, !snap.pinned);
    } catch (err) {
      res = { ok: false, error: err?.message || String(err) };
    }
    // A closed window must not invalidate the list request of the one opened since.
    if (runtime.exited || state.backupModal !== bm) return;
    if (res?.ok) setNotice('ok', `${res.pinned ? 'Pinned' : 'Unpinned'} backup ${snap.id}`);
    else setNotice('warn', `Could not change pin: ${res?.error || 'write error'}`);
    await refreshBackupModalSnapshots(bm);
    render();
  }

  async function createManualBackupAction(note = 'TUI checkpoint') {
    if (typeof createBackupSnapshot !== 'function') {
      setNotice('warn', 'Backup engine unavailable');
      render();
      return;
    }
    if (typeof beginBusy === 'function') beginBusy('Creating backup checkpoint…');
    render();
    let res;
    const backupStartedAt = Date.now();
    try {
      await new Promise((r) => setImmediate(r));
      res = await Promise.resolve(createBackupSnapshot({ trigger: 'manual', note }));
    } catch (err) {
      res = { ok: false, error: err?.message || String(err) };
    } finally {
      if (typeof endBusy === 'function') endBusy(true);
    }
    recordTuiActivity(
      {
        action: 'backup',
        targets: res?.ok && res.snapshot?.id ? [res.snapshot.id] : [],
        outcome: res?.ok ? 'ok' : 'failed',
        durationMs: Date.now() - backupStartedAt,
        summary: 'Backup checkpoint',
        ...(res?.ok && res.snapshot?.id ? { backupId: res.snapshot.id } : {}),
        ...(res?.ok ? {} : { error: res?.error || 'unknown error' }),
      },
      { config: state.config }
    );
    if (!res?.ok) {
      setNotice('error', `Backup failed: ${res?.error || 'unknown error'}`);
      render();
      return;
    }
    const snapId = res.snapshot?.id || 'created';
    const fileCount = res.snapshot?.entries?.length || 0;
    if (state.backupModal) {
      await refreshBackupModalSnapshots(state.backupModal);
      state.backupModal.selectedSnap = 0;
      state.backupModal.snapScroll = 0;
    }
    if (res.retentionWarning) {
      setNotice('warn', `Backup checkpoint saved: ${snapId} (${fileCount} file(s)); prune warning: ${res.retentionWarning}`);
    } else {
      setNotice('ok', `Backup checkpoint saved: ${snapId} (${fileCount} file(s))`);
    }
    render();
  }

  function applyBackupSnapshotFilesResult(bm, snapId, res) {
    if (runtime.exited || state.backupModal !== bm || bm.view !== 'snapshots' || getFilteredSnapshots(bm)[bm.selectedSnap]?.id !== snapId) {
      return;
    }
    if (!res?.ok || !res.snapshot) {
      setNotice('error', `Could not load snapshot ${snapId}: ${res?.error || 'read error'}`);
      render();
      return;
    }
    bm.activeSnapshot = res.snapshot;
    explorer.applyChangedMapFromDelta(bm, snapId);
    explorer.computeDriftBadgesForSnapshot(bm, res.snapshot);
    bm.selectedFile = 0;
    bm.fileScroll = 0;
    bm.view = 'files';
    render();
    explorer.refreshActiveDiffPreview(bm);
  }

  function openBackupSnapshotFiles(bm) {
    if (!bm || typeof getBackupSnapshot !== 'function') return;
    const snapSummary = getFilteredSnapshots(bm)[bm.selectedSnap];
    if (!snapSummary?.id) return;
    const reqId = ++backupFilesReqId;
    const snapId = snapSummary.id;
    const maybeRes = getBackupSnapshot(snapId);
    if (maybeRes && typeof maybeRes.then === 'function') {
      if (typeof beginBusy === 'function') beginBusy(`Loading snapshot ${snapId}…`);
      render();
      return maybeRes
        .then((res) => {
          if (reqId !== backupFilesReqId) return;
          applyBackupSnapshotFilesResult(bm, snapId, res);
        })
        .catch((err) => {
          if (reqId !== backupFilesReqId || runtime.exited || state.backupModal !== bm) return;
          setNotice('error', `Could not load snapshot ${snapId}: ${err?.message || err}`);
          render();
        })
        .finally(() => {
          if (typeof endBusy === 'function') endBusy(reqId === backupFilesReqId);
          if (!runtime.exited) render();
        });
    }
    applyBackupSnapshotFilesResult(bm, snapId, maybeRes);
  }

  function applyBackupFileDiffResult(bm, snapId, entry, res) {
    if (
      runtime.exited ||
      state.backupModal !== bm ||
      bm.view !== 'files' ||
      bm.activeSnapshot?.id !== snapId ||
      getVisibleBackupFiles(bm)[bm.selectedFile]?.path !== entry.path
    ) {
      return;
    }
    if (!res?.ok) {
      setNotice('error', `Diff failed: ${res?.error || 'unknown error'}`);
      render();
      return;
    }
    const fileDiff = res.files?.[0];
    if (!fileDiff) {
      setNotice('info', 'No diff available for selected file');
      render();
      return;
    }
    if (fileDiff.status === 'error') {
      setNotice('warn', `Cannot diff ${path.basename(entry.path)}: ${fileDiff.error}`);
      render();
      return;
    }
    const safeBase = sanitizeText(path.basename(entry.path)).replace(/[\r\n]+/g, ' ');
    const safePath = sanitizeText(entry.path).replace(/[\r\n]+/g, ' ');
    const safeSnapId = sanitizeText(snapId).replace(/[\r\n]+/g, ' ');
    bm.diffTitle = safeBase;
    bm.diffTargetPath = entry.path;
    bm.diffLines =
      fileDiff.status === 'identical'
        ? Array.isArray(fileDiff.unifiedLines) && fileDiff.unifiedLines.length > 0
          ? fileDiff.unifiedLines
          : [`--- backup:${safeSnapId} (${safePath})`, `+++ live (${safePath})`, '(files are identical)']
        : fileDiff.unifiedLines || [];
    bm.diffScroll = 0;
    bm.view = 'diff';
    render();
  }

  function openBackupFileDiff(bm) {
    if (!bm?.activeSnapshot || typeof diffBackupSnapshot !== 'function') return;
    const entry = getVisibleBackupFiles(bm)[bm.selectedFile];
    if (!entry?.path) return;
    const reqId = ++backupDiffReqId;
    const snapId = bm.activeSnapshot.id;
    const maybeRes = explorer.resolveFileDiffCall(bm, snapId, entry.path);
    if (maybeRes && typeof maybeRes.then === 'function') {
      if (typeof beginBusy === 'function') beginBusy(`Diffing ${path.basename(entry.path)}…`);
      render();
      return maybeRes
        .then((res) => {
          if (reqId !== backupDiffReqId) return;
          applyBackupFileDiffResult(bm, snapId, entry, res);
        })
        .catch((err) => {
          if (reqId !== backupDiffReqId || runtime.exited || state.backupModal !== bm) return;
          setNotice('error', `Diff failed: ${err?.message || err}`);
          render();
        })
        .finally(() => {
          if (typeof endBusy === 'function') endBusy(reqId === backupDiffReqId);
          if (!runtime.exited) render();
        });
    }
    applyBackupFileDiffResult(bm, snapId, entry, maybeRes);
  }

  function applyRestoredConfigIfNeeded(restoredItems) {
    if (!Array.isArray(restoredItems) || restoredItems.length === 0) return;
    const activeCfgNorm = normalizeFsPath(getConfigPath());
    const touchedConfig = restoredItems.some(
      (item) => typeof item?.path === 'string' && normalizeFsPath(item.path) === activeCfgNorm
    );
    if (!touchedConfig || typeof loadConfig !== 'function') return;
    const reloaded = loadConfig();
    if (!reloaded || typeof reloaded !== 'object') return;
    reloadCustomThemes();
    setTheme(reloaded.theme || DEFAULT_CONFIG.theme);
    applyConfigPinsAndIgnores(state.harnesses, reloaded);
    applyNoColorMode?.(reloaded.noColor === true);
    applyOscProgressMode?.(reloaded.oscProgress !== false);
    applyNetworkTimeoutConfig?.(reloaded.networkTimeout ?? null);
    applyOfflineModeConfig?.(reloaded.offlineMode === true);
    applyUseGithubTokenConfig?.(reloaded.useGithubToken !== false);
    resetFrameBuffer?.();
    if (typeof resolveIconMode === 'function') {
      const nextIcon = actions.resolveEffectiveIconWithOverrides(reloaded.icons || DEFAULT_CONFIG.icons, { ignoreOverrides: true });
      setIconMode(nextIcon.mode);
      state.iconInfo = nextIcon;
    }
    if ('mouse' in reloaded) {
      state.mouseEnabled = Boolean(reloaded.mouse);
      if (typeof applyMouseMode === 'function') applyMouseMode(state.mouseEnabled);
    }
    if (typeof reloaded.discoverLimitPerCategory === 'number') {
      state.discoverLimit = reloaded.discoverLimitPerCategory;
    }
    if ('discoverCategoryBreakdown' in reloaded) {
      state.discoverCategoryBreakdown = reloaded.discoverCategoryBreakdown !== false;
    }
    if ('detectDesktopApps' in reloaded) {
      state.detectDesktopApps = Boolean(reloaded.detectDesktopApps);
    }
    if (typeof applyConfigState === 'function') {
      applyConfigState(reloaded, { clearAllClearableOverrides: true });
    } else {
      state.config = reloaded;
    }
  }

  function confirmRestoreBackup(bm, singleFilePath = null, overrideSnap = null) {
    const snap = overrideSnap || bm?.activeSnapshot;
    if (!snap?.id || typeof restoreBackupSnapshot !== 'function') return;
    const isSingle = typeof singleFilePath === 'string' && singleFilePath.trim().length > 0;
    const fileCount = isSingle ? 1 : Array.isArray(snap.entries) ? snap.entries.filter((e) => e.kind === 'file').length : Number(snap.entryCount || 0);
    // Sanitize filename & snapshot ID in confirmation modal title/body (Round 3 H7)
    const safeBase = sanitizeText(path.basename(singleFilePath || '')).replace(/[\r\n]+/g, ' ');
    const safeSnapId = sanitizeText(snap.id).replace(/[\r\n]+/g, ' ');
    const safeTarget = sanitizeText(singleFilePath || '').replace(/[\r\n]+/g, ' ');
    state.confirm = {
      title: isSingle ? `Restore file · ${safeBase}` : `Restore snapshot · ${safeSnapId}`,
      destructive: true,
      selected: 1, // Safe default: Cancel
      lines: [
        `Snapshot: ${c.bold(theme.accent(safeSnapId))}`,
        isSingle
          ? `Target:   ${theme.warn(safeTarget)}`
          : `Scope:    ${theme.warn(`All ${fileCount} backed-up file(s)`)}`,
        'Safety:   A `pre-restore` snapshot of existing live files is taken automatically before writing.',
      ],
      onConfirm: async () => {
        if (typeof isBackupRestoreActive === 'function' && isBackupRestoreActive()) {
          setNotice('warn', 'A backup restore is already in progress — wait for it to finish');
          render();
          return;
        }
        if (typeof beginBusy === 'function') beginBusy('Restoring backup…');
        render();
        let res;
        const restoreCtrl = new AbortController();
        const restoreStartedAt = Date.now();
        try {
          const restoreOpts = isSingle
            ? { targetPath: singleFilePath, signal: restoreCtrl.signal }
            : { signal: restoreCtrl.signal };
          // Register the restore BEFORE any await so concurrent confirms are blocked and exit cleanup cancels warmup.
          const restorePromise = (async () => {
            await invalidateInventory({ buckets: ['ecosystem'] }, { signal: restoreCtrl.signal });
            if (restoreCtrl.signal.aborted) return { ok: false, cancelled: true, error: 'Restore cancelled' };
            await new Promise((r) => setImmediate(r));
            if (restoreCtrl.signal.aborted) return { ok: false, cancelled: true, error: 'Restore cancelled' };
            return restoreBackupSnapshot(snap.id, restoreOpts);
          })();
          const tracked = typeof trackActiveBackupRestore === 'function' ? trackActiveBackupRestore(restorePromise, restoreCtrl) : restorePromise;
          res = await tracked;
        } catch (err) {
          res = { ok: false, error: err?.message || String(err) };
        } finally {
          if (typeof endBusy === 'function') endBusy(true);
        }
        const activityBackupId = res?.preRestoreSnapshotId || (res?.ok ? snap.id : null);
        recordTuiActivity(
          {
            action: 'restore',
            targets: [snap.id],
            outcome: res?.ok ? 'ok' : res?.cancelled || restoreCtrl.signal.aborted ? 'cancelled' : 'failed',
            durationMs: Date.now() - restoreStartedAt,
            summary: isSingle ? 'Restore backup file' : 'Restore backup snapshot',
            ...(activityBackupId ? { backupId: activityBackupId } : {}),
            ...(res?.ok ? {} : { error: res?.error || 'unknown error' }),
          },
          { config: state.config }
        );
        if (!res?.ok) {
          if (Array.isArray(res?.restored) && res.restored.length > 0) {
            applyRestoredConfigIfNeeded(res.restored);
          }
          const partialPart =
            Array.isArray(res?.restored) && res.restored.length > 0
              ? ` (${res.restored.length} restored before failure${res.preRestoreSnapshotId ? `; pre-restore: ${res.preRestoreSnapshotId}` : ''})`
              : '';
          setNotice('error', `Restore failed: ${res?.error || 'unknown error'}${partialPart}`);
          render();
          return;
        }
        applyRestoredConfigIfNeeded(res.restored);
        if (state.backupModal) {
          await refreshBackupModalSnapshots(state.backupModal);
          if (state.backupModal?.view === 'diff') {
            const targetModal = state.backupModal;
            const targetSnapId = snap.id;
            const targetDiffPath = targetModal.diffTargetPath;
            const diffReqId = ++backupDiffReqId;
            let liveDiff = null;
            if (typeof diffBackupSnapshot === 'function' && targetDiffPath) {
              try {
                liveDiff = await Promise.resolve(diffBackupSnapshot(targetSnapId, targetDiffPath));
              } catch {
                liveDiff = null;
              }
            }
            const stillSameDiffContext =
              !runtime.exited &&
              diffReqId === backupDiffReqId &&
              state.backupModal === targetModal &&
              targetModal.view === 'diff' &&
              targetModal.activeSnapshot?.id === targetSnapId &&
              targetModal.diffTargetPath === targetDiffPath;
            if (stillSameDiffContext) {
              const fileDiff = liveDiff?.ok ? liveDiff.files?.[0] : null;
              if (fileDiff && fileDiff.status !== 'error') {
                const safePath = sanitizeText(targetDiffPath).replace(/[\r\n]+/g, ' ');
                targetModal.diffLines =
                  fileDiff.status === 'identical'
                    ? Array.isArray(fileDiff.unifiedLines) && fileDiff.unifiedLines.length > 0
                      ? fileDiff.unifiedLines
                      : [`--- backup:${safeSnapId} (${safePath})`, `+++ live (${safePath})`, '(files are identical)']
                    : fileDiff.unifiedLines || [];
                targetModal.diffScroll = 0;
              } else {
                targetModal.view = 'files';
                targetModal.diffLines = [];
                targetModal.diffScroll = 0;
              }
            }
          }
        }
        const prePart = res.preRestoreSnapshotId ? ` (pre-restore: ${res.preRestoreSnapshotId})` : '';
        if (res.retentionWarning) {
          setNotice('warn', `Restored ${res.restored.length} file(s) from ${safeSnapId}${prePart}; prune warning: ${res.retentionWarning}`);
        } else {
          setNotice('ok', `Restored ${res.restored.length} file(s) from ${safeSnapId}${prePart}`);
        }
        await refreshAfterMutation();
      },
    };
    render();
  }

  const explorer = createBackupExplorerActions(ctx, { confirmRestoreBackup });
  return {
    ...explorer,
    applyBackupListResult, openBackupsModal, refreshBackupModalSnapshots,
    createManualBackupAction, toggleBackupPinAction, applyBackupSnapshotFilesResult,
    openBackupSnapshotFiles, applyBackupFileDiffResult, openBackupFileDiff,
    applyRestoredConfigIfNeeded, confirmRestoreBackup,
    ...createExtraBackupActions({ state, runtime, services, core, helpers: { refreshBackupModalSnapshots } }),
  };
}
