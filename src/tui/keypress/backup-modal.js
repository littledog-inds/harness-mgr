// TUI keypress controller: backup-modal

import { stripAnsi } from '../../ansi.js';
import { isEnterKey, isUpKey, isDownKey, isLeftKey } from '../input.js';
import { scrubRedactedCopyText } from '../render.js';

// Backups & Restore modal (#199)
/**
 * Backup snapshots modal keys.
 * @param {Record<string, any>} ctx Keypress context ({ state, runtime, services, core, actions, actionMenu }).
 * @param {string} str
 * @param {any} key
 * @returns {Promise<boolean>} true when the key was consumed.
 */
export async function handleBackupModalKeypress(ctx, str, key) {
  const { state, runtime, core, actions } = ctx;
  const { render, setNotice, copyTextToClipboard } = core;
  const { createManualBackupAction, toggleBackupPinAction, openBackupSnapshotFiles, openBackupFileDiff, confirmRestoreBackup } = actions;
  const bm = state.backupModal;
  const maxScroll = Math.max(0, Math.floor(Number(runtime.lastHitMap.backupMaxScroll) || 0));
  if (key?.name === 'escape' || str === 'q') {
    state.backupModal = null;
    render();
    return true;
  }
  if (bm.view === 'diff') {
    if (key?.name === 'backspace' || str === '\x7f' || str === '\b' || isLeftKey(key)) {
      bm.view = 'files';
      bm.diffScroll = 0;
      render();
      return true;
    }
    if (str === 'c' || str === 'C') {
      const rawLines = Array.isArray(bm.diffLines) ? bm.diffLines : [];
      const payload = rawLines.map((l) => stripAnsi(String(l ?? ''))).join('\n').trimEnd();
      if (!payload) {
        setNotice('info', 'Nothing to copy');
        render();
        return true;
      }
      const safePayload = scrubRedactedCopyText(payload);
      copyTextToClipboard(safePayload, {
        onResult: (ok) => {
          setNotice(ok ? 'ok' : 'warn', ok ? 'Copied redacted backup diff to clipboard' : 'Clipboard unavailable');
        },
      });
      return true;
    }
    if (str === 'r' && bm.diffTargetPath) {
      confirmRestoreBackup?.(bm, bm.diffTargetPath);
      return true;
    }
    if (isUpKey(key) || str === 'k') {
      bm.diffScroll = Math.max(0, Math.min(maxScroll, bm.diffScroll || 0) - 1);
      render();
      return true;
    }
    if (isDownKey(key) || str === 'j') {
      bm.diffScroll = Math.min(maxScroll, (bm.diffScroll || 0) + 1);
      render();
      return true;
    }
    if (key?.name === 'pageup') {
      bm.diffScroll = Math.max(0, Math.min(maxScroll, bm.diffScroll || 0) - 8);
      render();
      return true;
    }
    if (key?.name === 'pagedown') {
      bm.diffScroll = Math.min(maxScroll, (bm.diffScroll || 0) + 8);
      render();
      return true;
    }
    if (key?.name === 'home') {
      bm.diffScroll = 0;
      render();
      return true;
    }
    if (key?.name === 'end') {
      bm.diffScroll = maxScroll;
      render();
      return true;
    }
    return true;
  }
  if (bm.view === 'files') {
    const entries = Array.isArray(bm.activeSnapshot?.entries) ? bm.activeSnapshot.entries : [];
    if (key?.name === 'backspace' || str === '\x7f' || str === '\b' || isLeftKey(key)) {
      bm.view = 'snapshots';
      bm.activeSnapshot = null;
      bm.selectedFile = 0;
      bm.fileScroll = 0;
      render();
      return true;
    }
    if (isUpKey(key) || str === 'k') {
      if (entries.length > 0) bm.selectedFile = Math.max(0, (bm.selectedFile || 0) - 1);
      render();
      return true;
    }
    if (isDownKey(key) || str === 'j') {
      if (entries.length > 0) bm.selectedFile = Math.min(entries.length - 1, (bm.selectedFile || 0) + 1);
      render();
      return true;
    }
    if (key?.name === 'pageup') {
      if (entries.length > 0) bm.selectedFile = Math.max(0, (bm.selectedFile || 0) - 6);
      render();
      return true;
    }
    if (key?.name === 'pagedown') {
      if (entries.length > 0) bm.selectedFile = Math.min(entries.length - 1, (bm.selectedFile || 0) + 6);
      render();
      return true;
    }
    if (key?.name === 'home') {
      bm.selectedFile = 0;
      render();
      return true;
    }
    if (key?.name === 'end') {
      bm.selectedFile = Math.max(0, entries.length - 1);
      render();
      return true;
    }
    if (str === 'v' || isEnterKey(key, str)) {
      openBackupFileDiff?.(bm);
      return true;
    }
    if (str === 'r') {
      const entry = entries[bm.selectedFile];
      if (entry?.path) confirmRestoreBackup?.(bm, entry.path);
      return true;
    }
    if (str === 'R') {
      confirmRestoreBackup?.(bm, null);
      return true;
    }
    return true;
  }
  // snapshots view
  const snaps = Array.isArray(bm.snapshots) ? bm.snapshots : [];
  if (str === 'n' || str === 'N') {
    createManualBackupAction?.('TUI checkpoint');
    return true;
  }
  if (str === 'p' || str === 'P') {
    await toggleBackupPinAction?.(bm);
    return true;
  }
  if (isUpKey(key) || str === 'k') {
    if (snaps.length > 0) bm.selectedSnap = Math.max(0, (bm.selectedSnap || 0) - 1);
    render();
    return true;
  }
  if (isDownKey(key) || str === 'j') {
    if (snaps.length > 0) bm.selectedSnap = Math.min(snaps.length - 1, (bm.selectedSnap || 0) + 1);
    render();
    return true;
  }
  if (key?.name === 'pageup') {
    if (snaps.length > 0) bm.selectedSnap = Math.max(0, (bm.selectedSnap || 0) - 6);
    render();
    return true;
  }
  if (key?.name === 'pagedown') {
    if (snaps.length > 0) bm.selectedSnap = Math.min(snaps.length - 1, (bm.selectedSnap || 0) + 6);
    render();
    return true;
  }
  if (key?.name === 'home') {
    bm.selectedSnap = 0;
    render();
    return true;
  }
  if (key?.name === 'end') {
    bm.selectedSnap = Math.max(0, snaps.length - 1);
    render();
    return true;
  }
  if (isEnterKey(key, str)) {
    openBackupSnapshotFiles?.(bm);
    return true;
  }
  return true;
}
