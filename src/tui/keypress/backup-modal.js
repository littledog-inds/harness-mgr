// TUI keypress controller: backup-modal (Time Machine explorer, Issues #199, #646)

import { sanitizeText, segmentGraphemes, stripAnsi } from '../../ansi.js';
import { isEnterKey, isUpKey, isDownKey, isLeftKey, isRightKey } from '../input.js';
import { scrubRedactedCopyText } from '../render.js';
import { getFilteredSnapshots, getVisibleBackupFiles } from '../backup-explorer.js';

function isBackspaceKey(str, key) {
  return key?.name === 'backspace' || str === '\x7f' || str === '\b';
}

async function handleSharedTimeMachineKey(bm, str, key, { core, actions }) {
  if (str === '[') {
    await actions.stepBackupSnapshotAction?.(bm, 1);
    return true;
  }
  if (str === ']') {
    await actions.stepBackupSnapshotAction?.(bm, -1);
    return true;
  }
  if (str === 'f') {
    await actions.cycleTimelineFilterAction?.(bm);
    return true;
  }
  if (str === 'm') {
    await actions.toggleDiffModeAction?.(bm);
    return true;
  }
  if (str === 'b') {
    await actions.toggleCompareMarkAction?.(bm);
    return true;
  }
  if (str === 'u') {
    await actions.undoLatestPreOpAction?.(bm);
    return true;
  }
  if (key?.name === 'tab') {
    const order = ['snapshots', 'files', 'diff'];
    const idx = order.indexOf(bm.view);
    const next = order[(idx + 1) % order.length];
    if (next === 'files' && !bm.activeSnapshot) {
      actions.openBackupSnapshotFiles?.(bm);
    } else if (next === 'diff' && (!bm.diffLines || bm.diffLines.length === 0)) {
      actions.openBackupFileDiff?.(bm);
    } else {
      bm.view = next;
      core.render?.();
    }
    return true;
  }
  return false;
}

function handleDiffPaneKey(bm, str, key, maxScroll, { core, actions }) {
  const { render, setNotice, copyTextToClipboard } = core;
  if (isBackspaceKey(str, key)) {
    bm.view = 'files';
    bm.diffScroll = 0;
    render?.();
    return true;
  }
  if (isLeftKey(key)) {
    actions.stepBackupSnapshotAction?.(bm, 1);
    return true;
  }
  if (isRightKey(key)) {
    actions.stepBackupSnapshotAction?.(bm, -1);
    return true;
  }
  if (str === 'n') {
    actions.jumpFileChangeAction?.(bm, -1);
    return true;
  }
  if (str === 'p') {
    actions.jumpFileChangeAction?.(bm, 1);
    return true;
  }
  if (str === 'H') {
    actions.openFileHistoryAction?.(bm);
    return true;
  }
  if (str === 'c') {
    const rawLines = Array.isArray(bm.diffLines) ? bm.diffLines : [];
    const payload = rawLines.map((l) => stripAnsi(String(l ?? ''))).join('\n').trimEnd();
    if (!payload) {
      setNotice?.('info', 'Nothing to copy');
      render?.();
      return true;
    }
    copyTextToClipboard?.(scrubRedactedCopyText(payload), {
      onResult: (ok) => setNotice?.(ok ? 'ok' : 'warn', ok ? 'Copied redacted backup diff to clipboard' : 'Clipboard unavailable'),
    });
    return true;
  }
  if (str === 'r' && bm.diffTargetPath) {
    actions.confirmRestoreBackup?.(bm, bm.diffTargetPath);
    return true;
  }
  if (str === 'R') {
    actions.confirmRestoreBackup?.(bm, null);
    return true;
  }
  if (isUpKey(key) || str === 'k') {
    bm.diffScroll = Math.max(0, Math.min(maxScroll, bm.diffScroll || 0) - 1);
    render?.();
    return true;
  }
  if (isDownKey(key) || str === 'j') {
    bm.diffScroll = Math.min(maxScroll, (bm.diffScroll || 0) + 1);
    render?.();
    return true;
  }
  if (key?.name === 'pageup') {
    bm.diffScroll = Math.max(0, Math.min(maxScroll, bm.diffScroll || 0) - 8);
    render?.();
    return true;
  }
  if (key?.name === 'pagedown') {
    bm.diffScroll = Math.min(maxScroll, (bm.diffScroll || 0) + 8);
    render?.();
    return true;
  }
  if (key?.name === 'home') {
    bm.diffScroll = 0;
    render?.();
    return true;
  }
  if (key?.name === 'end') {
    bm.diffScroll = maxScroll;
    render?.();
    return true;
  }
  return true;
}

function handleHistoryPaneKey(bm, str, key, { core, actions }) {
  const { render } = core;
  const revs = Array.isArray(bm.historyRevisions) ? bm.historyRevisions : [];
  if (isBackspaceKey(str, key) || str === 'H') {
    bm.view = 'files';
    render?.();
    actions.refreshActiveDiffPreview?.(bm);
    return true;
  }
  const move = (nextIdx) => {
    if (revs.length === 0) return;
    bm.selectedHistory = Math.max(0, Math.min(revs.length - 1, nextIdx));
    render?.();
    actions.refreshHistoryDiffPreview?.(bm);
  };
  if (isUpKey(key) || str === 'k' || str === 'n') {
    move((bm.selectedHistory || 0) - 1);
    return true;
  }
  if (isDownKey(key) || str === 'j' || str === 'p') {
    move((bm.selectedHistory || 0) + 1);
    return true;
  }
  if (key?.name === 'home') {
    move(0);
    return true;
  }
  if (key?.name === 'end') {
    move(revs.length - 1);
    return true;
  }
  if (isEnterKey(key, str)) {
    const rev = revs[bm.selectedHistory || 0];
    if (rev?.snapshotId) {
      let snaps = getFilteredSnapshots(bm);
      let idx = snaps.findIndex((s) => s.id === rev.snapshotId);
      if (idx < 0 && bm.timelineFilter && bm.timelineFilter !== 'all') {
        const allIdx = (Array.isArray(bm.snapshots) ? bm.snapshots : []).findIndex((s) => s.id === rev.snapshotId);
        if (allIdx >= 0) {
          bm.timelineFilter = 'all';
          idx = allIdx;
          core.setNotice?.('info', 'Cleared timeline filter to jump to revision');
        }
      }
      if (idx < 0) {
        core.setNotice?.('warn', `Snapshot ${rev.snapshotId} is no longer available in the timeline`);
        render?.();
        return true;
      }
      bm.selectedSnap = idx;
      bm.view = 'files';
      actions.loadSnapshotPreview?.(bm, rev.path);
    }
    return true;
  }
  if (str === 'r') {
    const rev = revs[bm.selectedHistory || 0];
    if (rev?.kind === 'absent' || rev?.status === 'absent-receipt') {
      core.setNotice?.('info', 'This revision is a Doctor creation receipt (restoring it removes the file); use `hm backup restore <id>` explicitly');
      render?.();
      return true;
    }
    if (rev?.status === 'removed') {
      if (rev.previousSnapshotId && rev.path) {
        actions.confirmRestoreBackup?.(bm, rev.path, { id: rev.previousSnapshotId });
      } else {
        core.setNotice?.('info', 'This revision records file removal; select an earlier revision to restore');
        render?.();
      }
      return true;
    }
    if (rev?.snapshotId && rev.path) {
      actions.confirmRestoreBackup?.(bm, rev.path, { id: rev.snapshotId });
    }
    return true;
  }
  return true;
}

async function handleFilesPaneKey(bm, str, key, { core, actions }) {
  const { render } = core;
  const entries = getVisibleBackupFiles(bm);
  if (isBackspaceKey(str, key) || isLeftKey(key)) {
    bm.view = 'snapshots';
    bm.activeSnapshot = null;
    bm.selectedFile = 0;
    bm.fileScroll = 0;
    render?.();
    return true;
  }
  if (isRightKey(key)) {
    actions.openBackupFileDiff?.(bm);
    return true;
  }
  const move = (nextIdx) => {
    if (entries.length === 0) return;
    bm.selectedFile = Math.max(0, Math.min(entries.length - 1, nextIdx));
    render?.();
    actions.refreshActiveDiffPreview?.(bm);
  };
  if (isUpKey(key) || str === 'k') {
    move((bm.selectedFile || 0) - 1);
    return true;
  }
  if (isDownKey(key) || str === 'j') {
    move((bm.selectedFile || 0) + 1);
    return true;
  }
  if (key?.name === 'pageup') {
    move((bm.selectedFile || 0) - 6);
    return true;
  }
  if (key?.name === 'pagedown') {
    move((bm.selectedFile || 0) + 6);
    return true;
  }
  if (key?.name === 'home') {
    move(0);
    return true;
  }
  if (key?.name === 'end') {
    move(entries.length - 1);
    return true;
  }
  if (str === 'c') {
    await actions.toggleChangedOnlyAction?.(bm);
    return true;
  }
  if (str === 'H') {
    await actions.openFileHistoryAction?.(bm);
    return true;
  }
  if (str === 'n') {
    await actions.jumpFileChangeAction?.(bm, -1);
    return true;
  }
  if (str === 'p') {
    await actions.jumpFileChangeAction?.(bm, 1);
    return true;
  }
  if (str === 'v' || isEnterKey(key, str)) {
    actions.openBackupFileDiff?.(bm);
    return true;
  }
  if (str === 'r') {
    const entry = entries[bm.selectedFile || 0];
    if (entry?.path) actions.confirmRestoreBackup?.(bm, entry.path);
    return true;
  }
  if (str === 'R') {
    actions.confirmRestoreBackup?.(bm, null);
    return true;
  }
  if (str === 'e') {
    actions.startBackupExportPrompt?.(bm, bm.activeSnapshot);
    return true;
  }
  if (str === 'd' || key?.name === 'delete') {
    actions.confirmDeleteBackup?.(bm, bm.activeSnapshot);
    return true;
  }
  return true;
}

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
      render?.();
    }
    return true;
  }
  if (bm.promptMode === 'export' && (key?.name === 'tab' || str === '\t')) {
    bm.promptRedact = bm.promptRedact === false;
    render?.();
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
    render?.();
    return true;
  }
  if (key?.ctrl && key?.name === 'w') {
    bm.promptBuffer = String(bm.promptBuffer || '').replace(/\S+\s*$/, '');
    render?.();
    return true;
  }
  if (key?.name === 'backspace' || str === '\x7f' || str === '\b') {
    const chars = Array.from(segmentGraphemes(String(bm.promptBuffer || '')));
    if (chars.length > 0) {
      chars.pop();
      bm.promptBuffer = chars.join('');
      render?.();
    }
    return true;
  }
  if (str && !key?.ctrl && !key?.meta) {
    if (appendBackupPromptText(bm, str, setNotice)) render?.();
  }
  return true;
}
/**
 * Backup snapshots modal keys.
 * @param {Record<string, any>} ctx Keypress context ({ state, runtime, services, core, actions, actionMenu }).
 * @param {string} str
 * @param {any} key
 * @returns {Promise<boolean>} true when the key was consumed.
 */
export async function handleBackupModalKeypress(ctx, str, key) {
  const { state, runtime, core, actions } = ctx;
  const bm = state.backupModal;
  const maxScroll = Math.max(0, Math.floor(Number(runtime.lastHitMap?.backupMaxScroll) || 0));
  if (bm.promptMode === 'note' || bm.promptMode === 'export') {
    return handleBackupPromptKeypress(bm, str, key, { render: core.render, setNotice: core.setNotice, actions });
  }
  if (key?.name === 'escape' || str === 'q') {
    state.backupModal = null;
    core.render?.();
    return true;
  }
  if (await handleSharedTimeMachineKey(bm, str, key, { core, actions })) return true;
  if (bm.view === 'diff') return handleDiffPaneKey(bm, str, key, maxScroll, { core, actions });
  if (bm.view === 'history') return handleHistoryPaneKey(bm, str, key, { core, actions });
  if (bm.view === 'files') return await handleFilesPaneKey(bm, str, key, { core, actions });

  // Timeline (`snapshots`) view
  const snaps = getFilteredSnapshots(bm);
  if (str === 'n') {
    actions.createManualBackupAction?.('TUI checkpoint');
    return true;
  }
  if (str === 'N') {
    actions.startBackupNotePrompt?.(bm);
    return true;
  }
  if (str === 'p') {
    await actions.toggleBackupPinAction?.(bm);
    return true;
  }
  if (str === 'P') {
    actions.confirmPruneBackups?.(bm);
    return true;
  }
  if (str === 'd' || str === 'x' || key?.name === 'delete') {
    actions.confirmDeleteBackup?.(bm, snaps[bm.selectedSnap || 0]);
    return true;
  }
  if (str === 'e') {
    actions.startBackupExportPrompt?.(bm, snaps[bm.selectedSnap || 0]);
    return true;
  }
  if (isLeftKey(key)) {
    actions.stepBackupSnapshotAction?.(bm, 1);
    return true;
  }
  if (isRightKey(key)) {
    actions.stepBackupSnapshotAction?.(bm, -1);
    return true;
  }
  if (str === 'R') {
    const highlighted = snaps[bm.selectedSnap || 0];
    if (highlighted?.id) actions.confirmRestoreBackup?.(bm, null, highlighted);
    return true;
  }
  const move = (nextIdx) => {
    if (snaps.length === 0) return;
    bm.selectedSnap = Math.max(0, Math.min(snaps.length - 1, nextIdx));
    core.render?.();
    actions.loadSnapshotPreview?.(bm);
  };
  if (isUpKey(key) || str === 'k') {
    move((bm.selectedSnap || 0) - 1);
    return true;
  }
  if (isDownKey(key) || str === 'j') {
    move((bm.selectedSnap || 0) + 1);
    return true;
  }
  if (key?.name === 'pageup') {
    move((bm.selectedSnap || 0) - 6);
    return true;
  }
  if (key?.name === 'pagedown') {
    move((bm.selectedSnap || 0) + 6);
    return true;
  }
  if (key?.name === 'home') {
    move(0);
    return true;
  }
  if (key?.name === 'end') {
    move(snaps.length - 1);
    return true;
  }
  if (isEnterKey(key, str)) {
    actions.openBackupSnapshotFiles?.(bm);
    return true;
  }
  return true;
}
