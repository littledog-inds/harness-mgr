// TUI keypress controller: backup-modal

import { sanitizeText, segmentGraphemes, stripAnsi } from '../../ansi.js';
import { isEnterKey, isUpKey, isDownKey, isLeftKey } from '../input.js';
import { scrubRedactedCopyText } from '../render.js';

const MAX_BACKUP_NOTE_CHARS = 240;
const MAX_BACKUP_EXPORT_CHARS = 1024;

function appendBackupPromptText(bm, rawText, setNotice) {
  const cleaned = sanitizeText(String(rawText ?? '')).replace(/[\r\n\t]+/g, ' ');
  if (!cleaned) return false;
  const cur = String(bm.promptBuffer || '');
  if (bm.promptMode === 'export') {
    if (cur.length + cleaned.length > MAX_BACKUP_EXPORT_CHARS) {
      setNotice?.('warn', `Export destination path is too long (max ${MAX_BACKUP_EXPORT_CHARS} characters)`);
      return true;
    }
    bm.promptBuffer = cur + cleaned;
    return true;
  }
  const remaining = Math.max(0, MAX_BACKUP_NOTE_CHARS - cur.length);
  if (remaining <= 0) return false;
  bm.promptBuffer = cur + cleaned.slice(0, remaining);
  return true;
}

/**
 * Append sanitized pasted text into an active backup modal text prompt (`note` or `export`).
 * Rejects overlong export paths without silently truncating them.
 *
 * @param {any} bm
 * @param {unknown} pastedText
 * @param {((level: string, msg: string) => void) | null} [setNotice]
 * @returns {boolean}
 */
export function handleBackupModalPaste(bm, pastedText, setNotice = null) {
  if (!bm || (bm.promptMode !== 'note' && bm.promptMode !== 'export')) return false;
  return appendBackupPromptText(bm, pastedText, setNotice);
}

async function handleBackupPromptKeypress(bm, str, key, { render, setNotice, actions }) {
  if (key?.name === 'escape') {
    if (typeof actions.cancelBackupPrompt === 'function') actions.cancelBackupPrompt(bm);
    else {
      bm.promptMode = null;
      bm.promptBuffer = '';
      bm.promptSnapshotId = null;
      render();
    }
    return true;
  }
  if (bm.promptMode === 'export' && (key?.name === 'tab' || str === '\t')) {
    bm.promptRedact = bm.promptRedact === false;
    render();
    return true;
  }
  if (isEnterKey(key, str)) {
    const val = String(bm.promptBuffer || '').trim();
    if (bm.promptMode === 'note') {
      bm.promptMode = null;
      bm.promptBuffer = '';
      actions.createManualBackupAction?.(val || 'TUI checkpoint');
      return true;
    }
    if (bm.promptMode === 'export') {
      await actions.submitBackupExportAction?.(bm, val, bm.promptRedact !== false);
      return true;
    }
  }
  if (key?.ctrl && key?.name === 'u') {
    bm.promptBuffer = '';
    render();
    return true;
  }
  if (key?.ctrl && key?.name === 'w') {
    bm.promptBuffer = String(bm.promptBuffer || '').replace(/\S+\s*$/, '');
    render();
    return true;
  }
  if (key?.name === 'backspace' || str === '\x7f' || str === '\b') {
    const chars = Array.from(segmentGraphemes(String(bm.promptBuffer || '')));
    if (chars.length > 0) {
      chars.pop();
      bm.promptBuffer = chars.join('');
      render();
    }
    return true;
  }
  if (str && !key?.ctrl && !key?.meta) {
    if (appendBackupPromptText(bm, str, setNotice)) render();
  }
  return true;
}

function handleBackupDiffKeypress(bm, str, key, { maxScroll, render, setNotice, copyTextToClipboard, confirmRestoreBackup }) {
  if (key?.name === 'backspace' || str === '\x7f' || str === '\b' || isLeftKey(key)) {
    bm.view = 'files';
    bm.diffScroll = 0;
    render();
    return true;
  }
  if (str === 'c') {
    const rawLines = Array.isArray(bm.diffLines) ? bm.diffLines : [];
    const payload = rawLines.map((l) => stripAnsi(String(l ?? ''))).join('\n').trimEnd();
    if (!payload) {
      setNotice('info', 'Nothing to copy');
      render();
      return true;
    }
    copyTextToClipboard(scrubRedactedCopyText(payload), {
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
  if (isUpKey(key) || str === 'k') bm.diffScroll = Math.max(0, Math.min(maxScroll, bm.diffScroll || 0) - 1);
  else if (isDownKey(key) || str === 'j') bm.diffScroll = Math.min(maxScroll, (bm.diffScroll || 0) + 1);
  else if (key?.name === 'pageup') bm.diffScroll = Math.max(0, Math.min(maxScroll, bm.diffScroll || 0) - 8);
  else if (key?.name === 'pagedown') bm.diffScroll = Math.min(maxScroll, (bm.diffScroll || 0) + 8);
  else if (key?.name === 'home') bm.diffScroll = 0;
  else if (key?.name === 'end') bm.diffScroll = maxScroll;
  else return true;
  render();
  return true;
}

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
  const {
    createManualBackupAction,
    toggleBackupPinAction,
    openBackupSnapshotFiles,
    openBackupFileDiff,
    confirmRestoreBackup,
    startBackupNotePrompt,
    startBackupExportPrompt,
    confirmDeleteBackup,
    confirmPruneBackups,
  } = actions;
  const bm = state.backupModal;
  const maxScroll = Math.max(0, Math.floor(Number(runtime.lastHitMap.backupMaxScroll) || 0));
  if (bm.promptMode === 'note' || bm.promptMode === 'export') {
    return handleBackupPromptKeypress(bm, str, key, { render, setNotice, actions });
  }
  if (key?.name === 'escape' || str === 'q') {
    state.backupModal = null;
    render();
    return true;
  }
  if (bm.view === 'diff') {
    return handleBackupDiffKeypress(bm, str, key, { maxScroll, render, setNotice, copyTextToClipboard, confirmRestoreBackup });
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
    if (str === 'e') {
      startBackupExportPrompt?.(bm, bm.activeSnapshot);
      return true;
    }
    if (str === 'd' || key?.name === 'delete') {
      confirmDeleteBackup?.(bm, bm.activeSnapshot);
      return true;
    }
    return true;
  }
  // snapshots view
  const snaps = Array.isArray(bm.snapshots) ? bm.snapshots : [];
  if (str === 'n') {
    createManualBackupAction?.('TUI checkpoint');
    return true;
  }
  if (str === 'N') {
    startBackupNotePrompt?.(bm);
    return true;
  }
  if (str === 'p') {
    await toggleBackupPinAction?.(bm);
    return true;
  }
  if (str === 'P') {
    confirmPruneBackups?.(bm);
    return true;
  }
  if (str === 'd' || str === 'x' || key?.name === 'delete') {
    confirmDeleteBackup?.(bm);
    return true;
  }
  if (str === 'e') {
    startBackupExportPrompt?.(bm);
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
