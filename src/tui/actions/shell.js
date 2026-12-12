// TUI action controller: shell profiles (#668). Diff, history jump, and restore all go through the backup store.

import { sanitizeText } from '../../ansi.js';

/**
 * @param {{ state: any, runtime: any, services: any, core: any, actions: Record<string, any> }} ctx Shared TUI context; `actions` is the late-bound aggregate of every action controller.
 */
export function createShellProfileActions(ctx) {
  const { state, core, actions } = ctx;
  const { setNotice, render } = core;

  /** Redacted diff of the live profile against its newest backup, in the read-only text modal. */
  async function shellProfileDiff(item) {
    const p = item?.shell;
    if (!p) return;
    // Lazy: the backup store module stays out of TUI startup.
    const { diffShellProfile } = await import('../../shell-profiles/index.js');
    const res = diffShellProfile(p);
    if (!res.ok) {
      setNotice(res.code === 'ENOBACKUP' ? 'info' : 'warn', res.error);
      render();
      return;
    }
    state.filtering = false;
    state.textModal = {
      title: `Diff · ${sanitizeText(p.displayPath || p.name)}`,
      subtitle: `${res.identical ? 'identical to' : 'changed since'} backup ${sanitizeText(res.snapshotId)}`,
      url: null,
      scrollOffset: 0,
      lines: res.lines.length > 0 ? res.lines : ['(no differences)'],
    };
    render();
  }

  /** Jump to the backup history, with the snapshot that holds this profile selected when it is already loaded. */
  function shellProfileHistory(item) {
    actions.openBackupsModal();
    const bm = state.backupModal;
    const wanted = item?.shell?.drift?.snapshotId;
    if (!bm || !wanted || !Array.isArray(bm.snapshots)) return;
    const idx = bm.snapshots.findIndex((s) => s?.id === wanted);
    if (idx >= 0) bm.selectedSnap = idx;
  }

  /** Restore the profile from its newest backup after the shared restore confirmation (it takes a pre-restore snapshot). */
  function shellProfileRestore(item) {
    const p = item?.shell;
    const snapshotId = p?.drift?.snapshotId;
    if (!p || !snapshotId) {
      setNotice('info', 'No backup contains this profile yet');
      render();
      return;
    }
    actions.confirmRestoreBackup({ activeSnapshot: { id: snapshotId, entries: [] } }, p.path);
  }

  return { shellProfileDiff, shellProfileHistory, shellProfileRestore };
}
