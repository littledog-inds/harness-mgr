// Additional TUI backup modal actions: delete, prune, export, and custom-note prompt (#645).

import { c, theme, sanitizeText } from '../../ansi.js';
import { formatBytes } from '../../updater.js';
import { recordTuiActivity } from './activity.js';

async function runBackupOpWithBusy(core, busyLabel, fn) {
  const { beginBusy, endBusy, render, trackActiveBackupRestore } = core;
  if (typeof beginBusy === 'function') beginBusy(busyLabel);
  render();
  const startedAt = Date.now();
  const ctrl = new AbortController();
  const opPromise = (async () => {
    await new Promise((r) => setImmediate(r));
    if (ctrl.signal.aborted) return { ok: false, code: 'EABORTED', error: 'Operation cancelled' };
    return fn(ctrl.signal);
  })();
  const tracked = typeof trackActiveBackupRestore === 'function' ? trackActiveBackupRestore(opPromise, ctrl) : opPromise;
  try {
    const res = await tracked;
    return { res, durationMs: Date.now() - startedAt };
  } catch (err) {
    return { res: { ok: false, error: err?.message || String(err) }, durationMs: Date.now() - startedAt };
  } finally {
    if (typeof endBusy === 'function') endBusy(true);
  }
}

function formatBackupExportNotice(res, snapId, destDir) {
  const kind = res.redacted ? 'redacted' : 'unredacted plaintext';
  const count = Array.isArray(res.exported) ? res.exported.length : 0;
  const skipped = Array.isArray(res.skipped) ? res.skipped : [];
  const skippedReasons = [...new Set(skipped.map((s) => sanitizeText(String(s?.reason || 'skipped'))).filter(Boolean))];
  const skippedSuffix =
    skipped.length > 0
      ? ` (${skipped.length} skipped${skippedReasons.length > 0 ? `: ${skippedReasons.join(', ')}` : ''})`
      : '';
  const dest = sanitizeText(res.destDir || destDir);
  return {
    level: res.warning || skipped.length > 0 ? 'warn' : 'ok',
    text: res.warning
      ? `Exported ${count} ${kind} file(s) to ${dest}${skippedSuffix} (may contain secrets)`
      : `Exported ${count} ${kind} file(s) from ${snapId} to ${dest}${skippedSuffix}`,
  };
}

/**
 * Create TUI actions for deleting, pruning, exporting, and creating custom-note backup checkpoints.
 *
 * @param {{ state: any, runtime: any, services: any, core: any, helpers: { refreshBackupModalSnapshots: (bm: any) => Promise<void> } }} ctx
 */
export function createExtraBackupActions(ctx) {
  const { state, runtime, services, core, helpers } = ctx;
  const { deleteBackupSnapshot, pruneBackupStore, exportBackupSnapshot } = services;
  const { setNotice, render } = core;
  const { refreshBackupModalSnapshots } = helpers;

  function startBackupNotePrompt(bm) {
    if (!bm) return;
    bm.promptMode = 'note';
    bm.promptBuffer = '';
    bm.promptSnapshotId = null;
    render();
  }

  function startBackupExportPrompt(bm, targetSnap = null) {
    if (!bm) return;
    const snap = targetSnap || bm.activeSnapshot || bm.snapshots?.[bm.selectedSnap || 0];
    if (!snap?.id) {
      setNotice('info', 'Select a backup snapshot to export');
      render();
      return;
    }
    bm.promptMode = 'export';
    bm.promptSnapshotId = snap.id;
    bm.promptRedact = true;
    bm.promptBuffer = `./hm-backup-${snap.id}`;
    render();
  }

  function cancelBackupPrompt(bm) {
    if (!bm) return;
    bm.promptMode = null;
    bm.promptBuffer = '';
    bm.promptSnapshotId = null;
    render();
  }

  async function submitBackupExportAction(bm, rawDestDir, redact = true) {
    const snapId = bm?.promptSnapshotId || bm?.activeSnapshot?.id || bm?.snapshots?.[bm?.selectedSnap || 0]?.id;
    const destDir = String(rawDestDir || '').trim();
    if (bm) {
      bm.promptMode = null;
      bm.promptBuffer = '';
      bm.promptSnapshotId = null;
    }
    if (!snapId || !destDir) {
      setNotice('warn', 'Export destination directory is required');
      render();
      return;
    }
    if (typeof exportBackupSnapshot !== 'function') {
      setNotice('warn', 'Backup export unavailable');
      render();
      return;
    }
    const { res, durationMs } = await runBackupOpWithBusy(core, `Exporting snapshot ${snapId}…`, (signal) =>
      exportBackupSnapshot(snapId, destDir, { redact: Boolean(redact), signal })
    );
    recordTuiActivity(
      {
        action: 'backup',
        targets: [snapId],
        outcome: res?.ok ? 'ok' : 'failed',
        durationMs,
        summary: redact ? 'Export redacted backup' : 'Export unredacted backup',
        ...(res?.ok ? { backupId: snapId } : { error: res?.error || 'unknown error' }),
      },
      { config: state.config }
    );
    if (runtime.exited) return;
    if (!res?.ok) {
      setNotice('error', `Export failed: ${res?.error || 'unknown error'}`);
      render();
      return;
    }
    const notice = formatBackupExportNotice(res, snapId, destDir);
    setNotice(notice.level, notice.text);
    render();
  }

  function confirmDeleteBackup(bm, targetSnap = null) {
    const snap = targetSnap || bm?.activeSnapshot || bm?.snapshots?.[bm?.selectedSnap || 0];
    if (!snap?.id || typeof deleteBackupSnapshot !== 'function') return;
    const safeId = sanitizeText(snap.id).replace(/[\r\n]+/g, ' ');
    const lines = [
      `Snapshot: ${c.bold(theme.accent(safeId))}`,
      `Files:    ${snap.entryCount ?? (snap.entries?.length || 0)} file(s)`,
      ...(snap.pinned ? [theme.warn('Warning:  This snapshot is currently pinned.')] : []),
      'Action:   Permanently remove manifest and garbage-collect unreferenced blobs.',
    ];
    state.confirm = {
      title: `Delete backup · ${safeId}`,
      destructive: true,
      selected: 1,
      lines,
      onConfirm: async () => {
        const { res, durationMs } = await runBackupOpWithBusy(core, `Deleting snapshot ${safeId}…`, (signal) =>
          deleteBackupSnapshot(snap.id, { signal })
        );
        recordTuiActivity(
          {
            action: 'backup',
            targets: [snap.id],
            outcome: res?.ok ? 'ok' : 'failed',
            durationMs,
            summary: 'Delete backup snapshot',
            ...(res?.ok ? {} : { error: res?.error || 'unknown error' }),
          },
          { config: state.config }
        );
        if (runtime.exited) return;
        if (!res?.ok) {
          setNotice('error', `Delete failed: ${res?.error || 'unknown error'}`);
          render();
          return;
        }
        if (state.backupModal === bm) {
          if (bm.view !== 'snapshots' && bm.activeSnapshot?.id === snap.id) {
            bm.view = 'snapshots';
            bm.activeSnapshot = null;
            bm.selectedFile = 0;
            bm.fileScroll = 0;
          }
          await refreshBackupModalSnapshots(bm);
        }
        const freed = formatBytes(res.freedBytes || 0);
        setNotice(
          res.gcSkipped || res.warning ? 'warn' : 'ok',
          res.gcSkipped ? `Deleted ${safeId} (blob GC skipped due to unreadable manifest(s))` : `Deleted ${safeId} (freed ${freed})`
        );
        render();
      },
    };
    render();
  }

  function confirmPruneBackups(bm) {
    if (!bm || typeof pruneBackupStore !== 'function') return;
    state.confirm = {
      title: 'Prune old backup snapshots',
      destructive: true,
      selected: 1,
      lines: [
        'Removes expired automatic snapshots and garbage-collects unreferenced blobs.',
        'Pinned snapshots are always kept.',
      ],
      toggles: [{ id: 'includeManual', label: 'Also prune old manual checkpoints (--include-manual)', checked: false }],
      onConfirm: async (confirmMeta) => {
        const includeManual = Boolean(confirmMeta?.toggles?.find((t) => t.id === 'includeManual')?.checked);
        const { res, durationMs } = await runBackupOpWithBusy(core, 'Pruning backup store…', (signal) =>
          pruneBackupStore({ includeManual, signal })
        );
        recordTuiActivity(
          {
            action: 'backup',
            targets: [],
            outcome: res?.ok ? 'ok' : 'failed',
            durationMs,
            summary: includeManual ? 'Prune backups (include manual)' : 'Prune backups',
            ...(res?.ok ? {} : { error: res?.error || 'unknown error' }),
          },
          { config: state.config }
        );
        if (runtime.exited) return;
        const prunedCount = Array.isArray(res?.prunedSnapshots) ? res.prunedSnapshots.length : 0;
        if (!res?.ok) {
          if (prunedCount > 0 && state.backupModal === bm) await refreshBackupModalSnapshots(bm);
          const prefix = prunedCount > 0 ? `Pruned ${prunedCount} snapshot(s) before error: ` : 'Prune failed: ';
          setNotice('error', `${prefix}${res?.error || 'unknown error'}`);
          render();
          return;
        }
        if (state.backupModal === bm) await refreshBackupModalSnapshots(bm);
        setNotice(
          res.warning ? 'warn' : 'ok',
          `Pruned ${prunedCount} snapshot(s), freed ${formatBytes(res.freedBytes || 0)}${res.warning ? ` (${res.warning})` : ''}`
        );
        render();
      },
    };
    render();
  }

  return {
    startBackupNotePrompt,
    startBackupExportPrompt,
    cancelBackupPrompt,
    submitBackupExportAction,
    confirmDeleteBackup,
    confirmPruneBackups,
  };
}
