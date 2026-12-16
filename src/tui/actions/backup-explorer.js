// Time Machine action controller helpers for the Backups & Restore modal (#646).
// Each function is top-level and concise to stay well below the 200-line size-ratchet cap.

import path from 'node:path';
import { sanitizeText } from '../../ansi.js';
import { classifyBackupEntryCategory, classifyTriggerFamily, normalizeCatalogPathKey } from '../../backup-catalog-helpers.js';
import { BACKUP_FILTER_CHIPS, getFilteredSnapshots, getVisibleBackupFiles } from '../backup-explorer.js';

function applyChangedMapFromDelta(bm, snapId) {
  const meta = bm?.snapshotDeltas?.[snapId];
  /** @type {Record<string, string>} */
  const map = {};
  if (Array.isArray(meta?.changedFiles)) {
    for (const f of meta.changedFiles) {
      if (typeof f?.path === 'string') map[normalizeCatalogPathKey(f.path)] = f.status || 'modified';
    }
  }
  bm.activeChangedMap = map;
}

function computeDriftBadgesForSnapshot(services, bm, snap) {
  if (!bm || !snap || typeof services.computeBackupEntryDrift !== 'function') return;
  /** @type {Record<string, string>} */
  const drift = {};
  const entries = Array.isArray(snap.entries) ? snap.entries : [];
  const ordered = [
    ...entries.filter((e) => classifyBackupEntryCategory(e) === 'shell-profile'),
    ...entries.filter((e) => classifyBackupEntryCategory(e) !== 'shell-profile'),
  ].slice(0, 40);
  for (const e of ordered) {
    if (!e?.path) continue;
    try {
      const res = services.computeBackupEntryDrift(e);
      if (typeof res === 'string') drift[normalizeCatalogPathKey(e.path)] = res;
    } catch {
      // Ignore single-file drift read errors.
    }
  }
  bm.driftByPath = drift;
}

function resolveFileDiffCall(services, bm, snapId, targetPath) {
  if (bm.compareSnapId && typeof services.diffBackupSnapshots === 'function') {
    return services.diffBackupSnapshots(bm.compareSnapId, snapId, { path: targetPath });
  }
  if (bm.diffMode !== 'vs-live' && typeof services.diffBackupSnapshots === 'function') {
    const allSnaps = Array.isArray(bm?.snapshots) ? bm.snapshots : [];
    const snapIdx = allSnaps.findIndex((s) => s?.id === snapId);
    const hasPrevSnap = snapIdx >= 0 && snapIdx + 1 < allSnaps.length;
    if (hasPrevSnap) {
      return services.diffBackupSnapshots('prev', snapId, { path: targetPath });
    }
  }
  if (typeof services.diffBackupSnapshot === 'function') {
    return services.diffBackupSnapshot(snapId, targetPath);
  }
  if (bm.diffMode !== 'vs-live' && typeof services.diffBackupSnapshots === 'function') {
    return services.diffBackupSnapshots('prev', snapId, { path: targetPath });
  }
  return null;
}

function hydrateTimelineDeltasImpl(env, bm) {
  if (!bm || typeof env.services.buildBackupLog !== 'function') return Promise.resolve();
  const reqId = ++env.seq.log;
  return Promise.resolve()
    .then(() => env.services.buildBackupLog({}))
    .then((res) => {
      if (env.runtime.exited || reqId !== env.seq.log || env.state.backupModal !== bm || !res?.ok) return;
      /** @type {Record<string, any>} */
      const map = {};
      for (const e of Array.isArray(res.entries) ? res.entries : []) {
        if (e?.id) map[e.id] = e;
      }
      bm.snapshotDeltas = map;
      if (bm.activeSnapshot?.id) applyChangedMapFromDelta(bm, bm.activeSnapshot.id);
      env.core.render?.();
    })
    .catch(() => {
      // Best-effort metadata hydration; timeline remains usable without delta counts.
    });
}

function refreshActiveDiffPreviewImpl(env, bm, explicitEntry = null) {
  if (!bm) return Promise.resolve();
  const reqId = ++env.seq.diff;
  const snap = bm.activeSnapshot;
  const entry = explicitEntry || getVisibleBackupFiles(bm)[bm.selectedFile || 0] || null;
  if (!snap?.id || !entry?.path) {
    bm.diffLines = [];
    bm.diffTitle = '';
    bm.diffTargetPath = null;
    bm.diffLoading = false;
    env.core.render?.();
    return Promise.resolve();
  }
  const safeBase = sanitizeText(path.basename(entry.path)).replace(/[\r\n]+/g, ' ');
  const safePath = sanitizeText(entry.path).replace(/[\r\n]+/g, ' ');
  const safeSnapId = sanitizeText(snap.id).replace(/[\r\n]+/g, ' ');
  bm.diffTitle = safeBase;
  bm.diffTargetPath = entry.path;
  bm.diffLoading = true;

  return Promise.resolve(resolveFileDiffCall(env.services, bm, snap.id, entry.path))
    .then((res) => {
      if (env.runtime.exited || reqId !== env.seq.diff || env.state.backupModal !== bm) return;
      bm.diffLoading = false;
      const fileDiff = res?.ok ? res.files?.[0] : null;
      if (!fileDiff) {
        bm.diffLines = res?.error ? [`! ${sanitizeText(res.error)}`] : [];
      } else if (fileDiff.status === 'error') {
        bm.diffLines = [`! Cannot diff ${safeBase}: ${sanitizeText(fileDiff.error || 'error')}`];
      } else if (fileDiff.status === 'identical') {
        bm.diffLines =
          Array.isArray(fileDiff.unifiedLines) && fileDiff.unifiedLines.length > 0
            ? fileDiff.unifiedLines
            : [`--- backup:${safeSnapId} (${safePath})`, '(no differences)'];
      } else {
        bm.diffLines = Array.isArray(fileDiff.unifiedLines) ? fileDiff.unifiedLines : [];
      }
      bm.diffScroll = 0;
      env.core.render?.();
    })
    .catch((err) => {
      if (env.runtime.exited || reqId !== env.seq.diff || env.state.backupModal !== bm) return;
      bm.diffLoading = false;
      bm.diffLines = [`! Diff failed: ${sanitizeText(err?.message || String(err))}`];
      env.core.render?.();
    });
}

function loadSnapshotPreviewImpl(env, bm, preferredPath = null) {
  if (!bm || typeof env.services.getBackupSnapshot !== 'function') return Promise.resolve();
  const snaps = getFilteredSnapshots(bm);
  if (snaps.length === 0) {
    ++env.seq.snap;
    ++env.seq.diff;
    bm.activeSnapshot = null;
    bm.diffLines = [];
    bm.diffLoading = false;
    env.core.render?.();
    return Promise.resolve();
  }
  bm.selectedSnap = Math.max(0, Math.min(bm.selectedSnap || 0, snaps.length - 1));
  const snapSummary = snaps[bm.selectedSnap];
  if (!snapSummary?.id) return Promise.resolve();
  const snapId = snapSummary.id;
  const reqId = ++env.seq.snap;
  if (bm.activeSnapshot?.id && bm.activeSnapshot.id !== snapId) {
    ++env.seq.diff;
    bm.activeSnapshot = null;
    bm.diffLines = [];
    bm.diffLoading = false;
  }

  return Promise.resolve(env.services.getBackupSnapshot(snapId))
    .then((res) => {
      if (env.runtime.exited || reqId !== env.seq.snap || env.state.backupModal !== bm) return;
      if (!res?.ok || !res.snapshot) {
        bm.activeSnapshot = null;
        bm.diffLines = [];
        env.core.setNotice?.('warn', `Could not load snapshot ${snapId}: ${res?.error || 'read error'}`);
        env.core.render?.();
        return;
      }
      bm.activeSnapshot = res.snapshot;
      applyChangedMapFromDelta(bm, snapId);
      computeDriftBadgesForSnapshot(env.services, bm, res.snapshot);
      const visible = getVisibleBackupFiles(bm);
      if (preferredPath) {
        const wantedKey = normalizeCatalogPathKey(preferredPath);
        const idx = visible.findIndex((e) => normalizeCatalogPathKey(e.path) === wantedKey);
        bm.selectedFile = idx >= 0 ? idx : Math.max(0, Math.min(bm.selectedFile || 0, Math.max(0, visible.length - 1)));
      } else {
        bm.selectedFile = Math.max(0, Math.min(bm.selectedFile || 0, Math.max(0, visible.length - 1)));
      }
      env.core.render?.();
      return refreshActiveDiffPreviewImpl(env, bm);
    })
    .catch(() => {
      // Keep modal responsive if preview load fails.
    });
}

function refreshHistoryDiffPreviewImpl(env, bm) {
  const rev = bm?.historyRevisions?.[bm.selectedHistory || 0];
  if (!rev?.snapshotId || !rev.path) return Promise.resolve();
  const reqId = ++env.seq.diff;
  bm.diffTitle = sanitizeText(path.basename(rev.path)).replace(/[\r\n]+/g, ' ');
  bm.diffTargetPath = rev.path;
  bm.diffLoading = true;
  const useCompare = Boolean(bm.compareSnapId && typeof env.services.diffBackupSnapshots === 'function');
  const baseRef = bm.diffMode === 'vs-live' ? null : rev.previousSnapshotId || null;
  const promise = useCompare
    ? Promise.resolve(env.services.diffBackupSnapshots(bm.compareSnapId, rev.snapshotId, { path: rev.path }))
    : bm.diffMode === 'vs-live' && typeof env.services.diffBackupSnapshot === 'function'
      ? Promise.resolve(env.services.diffBackupSnapshot(rev.snapshotId, rev.path))
      : typeof env.services.diffBackupSnapshots === 'function'
        ? Promise.resolve(env.services.diffBackupSnapshots(baseRef, rev.snapshotId, { path: rev.path }))
        : Promise.resolve(null);
  return promise
    .then((res) => {
      if (env.runtime.exited || reqId !== env.seq.diff || env.state.backupModal !== bm) return;
      bm.diffLoading = false;
      const f = res?.ok ? res.files?.[0] : null;
      bm.diffLines = f?.unifiedLines || [];
      bm.diffScroll = 0;
      env.core.render?.();
    })
    .catch(() => {
      if (env.runtime.exited || reqId !== env.seq.diff || env.state.backupModal !== bm) return;
      bm.diffLoading = false;
      env.core.render?.();
    });
}

function openFileHistoryImpl(env, bm) {
  if (!bm) return Promise.resolve();
  const focusPath = bm.diffTargetPath || getVisibleBackupFiles(bm)[bm.selectedFile || 0]?.path || null;
  if (!focusPath) {
    env.core.setNotice?.('info', 'Select a file first to inspect its history');
    env.core.render?.();
    return Promise.resolve();
  }
  bm.view = 'history';
  bm.historyPath = focusPath;
  bm.historyRevisions = [];
  bm.selectedHistory = 0;
  bm.historyScroll = 0;
  bm.historyLoading = true;
  env.core.render?.();
  if (typeof env.services.getBackupPathHistory !== 'function') {
    bm.historyLoading = false;
    env.core.render?.();
    return Promise.resolve();
  }
  const reqId = ++env.seq.history;
  return Promise.resolve(env.services.getBackupPathHistory(focusPath))
    .then((res) => {
      if (env.runtime.exited || reqId !== env.seq.history || env.state.backupModal !== bm) return;
      bm.historyLoading = false;
      bm.historyRevisions = res?.ok && Array.isArray(res.revisions) ? res.revisions : [];
      bm.selectedHistory = 0;
      env.core.render?.();
      return refreshHistoryDiffPreviewImpl(env, bm);
    })
    .catch((err) => {
      if (env.runtime.exited || reqId !== env.seq.history || env.state.backupModal !== bm) return;
      bm.historyLoading = false;
      env.core.setNotice?.('warn', `File history failed: ${err?.message || err}`);
      env.core.render?.();
    });
}

function jumpFileChangeImpl(env, bm, direction) {
  const focusPath = bm?.diffTargetPath || getVisibleBackupFiles(bm)[bm?.selectedFile || 0]?.path || null;
  const snaps = getFilteredSnapshots(bm);
  const curSnapId = bm?.activeSnapshot?.id || snaps[bm?.selectedSnap || 0]?.id || null;
  if (!focusPath || !curSnapId || typeof env.services.getBackupPathHistory !== 'function') return Promise.resolve();
  const curSnapIdx = snaps.findIndex((s) => s.id === curSnapId);
  return Promise.resolve(env.services.getBackupPathHistory(focusPath))
    .then((res) => {
      if (env.runtime.exited || env.state.backupModal !== bm || !res?.ok) return;
      const revSnapIds = new Set((res.revisions || []).map((r) => r.snapshotId));
      const step = direction > 0 ? 1 : -1;
      for (let i = curSnapIdx + step; i >= 0 && i < snaps.length; i += step) {
        if (revSnapIds.has(snaps[i].id)) {
          bm.selectedSnap = i;
          env.core.render?.();
          return loadSnapshotPreviewImpl(env, bm, focusPath);
        }
      }
      env.core.setNotice?.('info', direction > 0 ? 'No older snapshot changed this file' : 'No newer snapshot changed this file');
      env.core.render?.();
    })
    .catch(() => {
      // Best-effort history jump; keep current selection if store read fails.
    });
}

function undoLatestPreOpImpl(env, bm, confirmRestoreBackup) {
  const snaps = Array.isArray(bm?.snapshots) ? bm.snapshots : [];
  const preOp = snaps.find((s) => {
    const fam = classifyTriggerFamily(s?.trigger);
    return fam === 'pre-op' || fam === 'pre-restore';
  });
  if (!preOp?.id) {
    env.core.setNotice?.('info', 'No pre-op backup snapshot found to undo');
    env.core.render?.();
    return Promise.resolve();
  }
  if (typeof env.services.getBackupSnapshot !== 'function') return Promise.resolve();
  return Promise.resolve(env.services.getBackupSnapshot(preOp.id))
    .then((res) => {
      if (env.runtime.exited || env.state.backupModal !== bm || !res?.ok || !res.snapshot) {
        env.core.setNotice?.('warn', `Could not load pre-op snapshot ${preOp.id}`);
        env.core.render?.();
        return;
      }
      confirmRestoreBackup(bm, null, res.snapshot);
    })
    .catch((err) => {
      env.core.setNotice?.('warn', `Undo pre-op failed: ${err?.message || err}`);
      env.core.render?.();
    });
}

/**
 * Create Time Machine explorer actions bound to the shared TUI context.
 *
 * @param {{ state: any, runtime: any, services: any, core: any, actions: Record<string, any> }} ctx
 * @param {{ confirmRestoreBackup: Function }} baseActions
 */
export function createBackupExplorerActions(ctx, { confirmRestoreBackup }) {
  const env = { state: ctx.state, runtime: ctx.runtime, services: ctx.services, core: ctx.core, seq: { log: 0, snap: 0, diff: 0, history: 0 } };
  return {
    resolveFileDiffCall: (bm, snapId, targetPath) => resolveFileDiffCall(env.services, bm || env.state.backupModal, snapId, targetPath),
    hydrateTimelineDeltas: (bm) => hydrateTimelineDeltasImpl(env, bm || env.state.backupModal),
    applyChangedMapFromDelta,
    computeDriftBadgesForSnapshot: (bm, snap) => computeDriftBadgesForSnapshot(env.services, bm || env.state.backupModal, snap),
    refreshActiveDiffPreview: (bm, entry) => refreshActiveDiffPreviewImpl(env, bm || env.state.backupModal, entry),
    loadSnapshotPreview: (bm, preferredPath) => loadSnapshotPreviewImpl(env, bm || env.state.backupModal, preferredPath),
    stepBackupSnapshotAction(bm, delta) {
      const target = bm || env.state.backupModal;
      const snaps = getFilteredSnapshots(target);
      if (snaps.length === 0) return Promise.resolve();
      const prevIdx = target.selectedSnap || 0;
      const nextIdx = Math.max(0, Math.min(snaps.length - 1, prevIdx + delta));
      if (nextIdx === prevIdx && target.activeSnapshot?.id === snaps[nextIdx]?.id) return Promise.resolve();
      const focusPath = target.diffTargetPath || getVisibleBackupFiles(target)[target.selectedFile || 0]?.path || null;
      target.selectedSnap = nextIdx;
      env.core.render?.();
      return loadSnapshotPreviewImpl(env, target, focusPath);
    },
    cycleTimelineFilterAction(bm) {
      const target = bm || env.state.backupModal;
      if (!target) return Promise.resolve();
      const idx = BACKUP_FILTER_CHIPS.findIndex((c) => c.id === (target.timelineFilter || 'all'));
      const next = BACKUP_FILTER_CHIPS[(idx + 1) % BACKUP_FILTER_CHIPS.length].id;
      target.timelineFilter = next;
      target.selectedSnap = 0;
      target.snapScroll = 0;
      env.core.setNotice?.('info', `Backup filter: ${next === 'shell-profile' ? 'Shell profiles' : next}`);
      env.core.render?.();
      return loadSnapshotPreviewImpl(env, target);
    },
    toggleChangedOnlyAction(bm) {
      const target = bm || env.state.backupModal;
      if (!target) return Promise.resolve();
      target.changedOnly = !target.changedOnly;
      target.selectedFile = 0;
      target.fileScroll = 0;
      env.core.setNotice?.('info', target.changedOnly ? 'Showing changed files only' : 'Showing all snapshot files');
      env.core.render?.();
      return target.view === 'history' ? refreshHistoryDiffPreviewImpl(env, target) : refreshActiveDiffPreviewImpl(env, target);
    },
    toggleDiffModeAction(bm) {
      const target = bm || env.state.backupModal;
      if (!target) return Promise.resolve();
      if (target.compareSnapId) {
        target.compareSnapId = null;
        env.core.setNotice?.('info', `Cleared compare anchor; diff mode: ${target.diffMode === 'vs-live' ? 'vs live' : 'vs previous'}`);
      } else {
        target.diffMode = target.diffMode === 'vs-live' ? 'vs-prev' : 'vs-live';
        env.core.setNotice?.('info', target.diffMode === 'vs-live' ? 'Diff mode: Snapshot vs Live' : 'Diff mode: Snapshot vs Previous');
      }
      env.core.render?.();
      return target.view === 'history' ? refreshHistoryDiffPreviewImpl(env, target) : refreshActiveDiffPreviewImpl(env, target);
    },
    toggleCompareMarkAction(bm) {
      const target = bm || env.state.backupModal;
      const snap = getFilteredSnapshots(target)[target?.selectedSnap || 0];
      if (!snap?.id) return Promise.resolve();
      target.compareSnapId = target.compareSnapId === snap.id ? null : snap.id;
      env.core.setNotice?.(target.compareSnapId ? 'ok' : 'info', target.compareSnapId ? `Marked ${snap.id} as compare base [A]` : 'Cleared compare snapshot anchor');
      env.core.render?.();
      return target.view === 'history' ? refreshHistoryDiffPreviewImpl(env, target) : refreshActiveDiffPreviewImpl(env, target);
    },
    openFileHistoryAction: (bm) => openFileHistoryImpl(env, bm || env.state.backupModal),
    refreshHistoryDiffPreview: (bm) => refreshHistoryDiffPreviewImpl(env, bm || env.state.backupModal),
    jumpFileChangeAction: (bm, direction) => jumpFileChangeImpl(env, bm || env.state.backupModal, direction),
    undoLatestPreOpAction: (bm) => undoLatestPreOpImpl(env, bm || env.state.backupModal, confirmRestoreBackup),
  };
}
