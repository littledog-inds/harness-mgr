// Pure TUI renderer & state helpers for the Backups & Restore modal (Issue #199).
// Zero filesystem or network I/O; strictly respects NO_COLOR, --ascii, and grapheme-safe width clamping.

import {
  c,
  theme,
  BOX,
  icons,
  padRight,
  truncateVisible,
  visibleLength,
  paintSelectedRow,
  renderBox,
  sanitizeText,
  getIconMode,
  getUiGlyphs,
} from '../ansi.js';
import { formatBytes } from '../updater.js';

export function createBackupModalState({
  snapshots = [],
  totalBlobBytes = 0,
  storeError = null,
  scanErrors = [],
  loading = false,
  autoBackupEnabled = true,
  autoBackupScope = null,
} = {}) {
  return {
    autoBackupScope,
    autoBackupEnabled: autoBackupEnabled !== false,
    view: 'snapshots', // 'snapshots' | 'files' | 'diff'
    snapshots: Array.isArray(snapshots) ? snapshots : [],
    totalBlobBytes: Number.isFinite(Number(totalBlobBytes)) ? Number(totalBlobBytes) : 0,
    storeError: typeof storeError === 'string' && storeError.trim() ? storeError.trim() : null,
    scanErrors: Array.isArray(scanErrors) ? scanErrors : [],
    loading: Boolean(loading),
    selectedSnap: 0,
    snapScroll: 0,
    activeSnapshot: null,
    selectedFile: 0,
    fileScroll: 0,
    diffTitle: '',
    diffTargetPath: null,
    diffLines: [],
    diffScroll: 0,
    statusMessage: null,
  };
}

export function clampBackupModalState(bm) {
  if (!bm || typeof bm !== 'object') return;
  const snaps = Array.isArray(bm.snapshots) ? bm.snapshots : [];
  bm.selectedSnap = snaps.length > 0 ? Math.max(0, Math.min(bm.selectedSnap || 0, snaps.length - 1)) : 0;
  const entries = Array.isArray(bm.activeSnapshot?.entries) ? bm.activeSnapshot.entries : [];
  bm.selectedFile = entries.length > 0 ? Math.max(0, Math.min(bm.selectedFile || 0, entries.length - 1)) : 0;
  const diffLen = Array.isArray(bm.diffLines) ? bm.diffLines.length : 0;
  bm.diffScroll = Math.max(0, Math.min(bm.diffScroll || 0, Math.max(0, diffLen - 1)));
}

export function scrollBackupModal(bm, delta, maxScroll = 0) {
  if (!bm || typeof bm !== 'object') return false;
  const step = Math.trunc(Number(delta) || 0);
  if (step === 0) return false;
  if (bm.view === 'diff') {
    const cap = Math.max(0, Math.floor(Number(maxScroll) || 0));
    const prev = Math.max(0, Math.min(cap, bm.diffScroll || 0));
    const next = Math.max(0, Math.min(cap, prev + step));
    bm.diffScroll = next;
    return next !== prev;
  }
  if (bm.view === 'files') {
    const entries = Array.isArray(bm.activeSnapshot?.entries) ? bm.activeSnapshot.entries : [];
    if (entries.length === 0) return false;
    const prev = bm.selectedFile || 0;
    const next = Math.max(0, Math.min(entries.length - 1, prev + step));
    bm.selectedFile = next;
    return next !== prev;
  }
  const snaps = Array.isArray(bm.snapshots) ? bm.snapshots : [];
  if (snaps.length === 0) return false;
  const prev = bm.selectedSnap || 0;
  const next = Math.max(0, Math.min(snaps.length - 1, prev + step));
  bm.selectedSnap = next;
  return next !== prev;
}

function formatTriggerBadges(snap) {
  const trigger = snap?.trigger;
  const kind =
    trigger === 'manual'
      ? theme.accent('[manual]')
      : trigger === 'auto:periodic'
        ? theme.muted('[auto]')
        : theme.warn('[pre-op]');
  return snap?.pinned ? `${kind}${theme.ok('[pinned]')}` : kind;
}

function formatAge(isoStr, nowMs) {
  const then = Date.parse(isoStr || '');
  if (!Number.isFinite(then)) return 'never';
  const minutes = Math.max(0, Math.floor((nowMs - then) / 60_000));
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
}

function formatShortTimestamp(isoStr) {
  const safe = sanitizeText(isoStr || '');
  if (safe.length >= 16) return safe.slice(0, 16).replace('T', ' ');
  return safe || getUiGlyphs().dash;
}

function computeScrollWindow(selected, prevScroll, total, maxVisible) {
  if (total <= 0) return 0;
  let start = Math.max(0, Math.min(prevScroll || 0, Math.max(0, total - maxVisible)));
  if (selected < start) start = selected;
  if (selected >= start + maxVisible) start = selected - maxVisible + 1;
  return start;
}

/**
 * Pure renderer for the Backups & Restore modal overlay.
 * Returns `{ lines, visibleStart, visibleCount, listStartOffset, maxScroll, view }`.
 */
export function renderBackupModal(bm, totalW, totalH, meta = null) {
  const safeW = Math.max(36, Math.floor(Number(totalW) || 80));
  const safeH = Math.max(10, Math.floor(Number(totalH) || 24));
  const boxW = Math.min(safeW, Math.max(Math.min(58, safeW), Math.min(108, safeW - 4)));
  const boxH = Math.min(safeH, Math.max(Math.min(12, safeH), Math.min(30, safeH - 2)));
  const innerW = Math.max(16, boxW - 2);
  const innerH = Math.max(4, boxH - 2);
  const isAscii = getIconMode() === 'ascii';
  const g = getUiGlyphs(isAscii);
  const arrowKey = g.arrowsUD;
  const hChar = isAscii ? '-' : BOX.h;
  const ruleLine = ' ' + theme.border(hChar.repeat(Math.max(1, innerW - 2)));

  const view = bm?.view === 'files' || bm?.view === 'diff' ? bm.view : 'snapshots';
  // Chrome inside inner box: header (1) + top rule (1) + bottom rule (1) + footer (1) = 4
  const bodyRows = Math.max(1, innerH - 4);
  const content = [];
  let title = c.bold(theme.accent('Backups & Restore'));
  let rightTitle = '';
  let visibleStart = 0;
  let visibleCount = 0;
  let maxScroll = 0;
  let scrollbar = null;
  const listStartOffset = 3; // top border (1) + header (1) + rule (1)

  if (view === 'snapshots') {
    const snaps = Array.isArray(bm?.snapshots) ? bm.snapshots : [];
    const sel = snaps.length > 0 ? Math.max(0, Math.min(bm?.selectedSnap || 0, snaps.length - 1)) : 0;
    const storeSizeStr = formatBytes(bm?.totalBlobBytes || 0);
    const scanErrCount = Array.isArray(bm?.scanErrors) ? bm.scanErrors.length : 0;
    const scanWarnTag =
      scanErrCount > 0 ? `  ${theme.warn(`(${scanErrCount} unreadable manifest${scanErrCount === 1 ? '' : 's'})`)}` : '';
    // Profiles can share a store: only this profile's periodic snapshots count.
    const lastAuto = snaps.find(
      (s) => s.trigger === 'auto:periodic' && (!bm?.autoBackupScope || !s.scope || s.scope === bm.autoBackupScope)
    );
    const autoState = bm?.autoBackupEnabled === false ? 'OFF' : 'ON';
    const headerText = ` ${theme.subtle(`Auto-backup: ${autoState} ${g.sep} last ${formatAge(lastAuto?.createdAt, Date.now())} ${g.sep} ${snaps.length} snapshot${snaps.length === 1 ? '' : 's'} ${g.sep} ${storeSizeStr}`)}${scanWarnTag}`;
    content.push(truncateVisible(headerText, innerW));
    content.push(ruleLine);

    if (bm?.loading) {
      content.push(truncateVisible(`   ${theme.subtle(`Loading backup snapshots${g.ellipsis}`)}`, innerW));
      while (content.length < 2 + bodyRows) content.push('');
    } else if (bm?.storeError) {
      content.push(
        truncateVisible(`   ${theme.err(`Backup store unreadable: ${sanitizeText(bm.storeError)}`)}`, innerW)
      );
      if (bodyRows >= 2) {
        content.push(
          truncateVisible(
            `   ${theme.subtle('Check store permissions or HM_BACKUP_DIR, then re-open Backups.')}`,
            innerW
          )
        );
      }
      while (content.length < 2 + bodyRows) content.push('');
    } else if (snaps.length === 0) {
      if (scanErrCount > 0) {
        content.push(
          truncateVisible(
            `   ${theme.warn(`Backup store has ${scanErrCount} unreadable/corrupt manifest(s) and 0 readable snapshots.`)}`,
            innerW
          )
        );
        if (bodyRows >= 2) {
          const firstErr = sanitizeText(bm.scanErrors[0]?.error || bm.scanErrors[0]?.path || 'corrupt manifest');
          content.push(truncateVisible(`   ${theme.muted(`First error: ${firstErr}`)}`, innerW));
        }
      } else {
        content.push(truncateVisible(`   ${theme.muted('No backup snapshots yet.')}`, innerW));
        if (bodyRows >= 2) {
          content.push(
            truncateVisible(
              `   ${theme.subtle('Press')} ${theme.keyCap('n')} ${theme.subtle('to create your first checkpoint.')}`,
              innerW
            )
          );
        }
      }
      while (content.length < 2 + bodyRows) content.push('');
    } else {
      visibleStart = computeScrollWindow(sel, bm?.snapScroll || 0, snaps.length, bodyRows);
      const visible = snaps.slice(visibleStart, visibleStart + bodyRows);
      visibleCount = visible.length;
      if (snaps.length > bodyRows) {
        rightTitle = theme.muted(`${sel + 1}/${snaps.length}`);
        scrollbar = { offset: visibleStart, visible: bodyRows, total: snaps.length };
      }

      const compact = innerW < 74;
      for (let i = 0; i < visible.length; i++) {
        const idx = visibleStart + i;
        const s = visible[i];
        const isSel = idx === sel;
        const ptr = isSel ? theme.accent(` ${icons.pointer} `) : '   ';
        const timeStr = theme.muted(formatShortTimestamp(s.createdAt));
        const trigStr = formatTriggerBadges(s);
        const countStr = theme.subtle(`${s.entryCount ?? (s.entries?.length || 0)}f`);
        const sizeStr = theme.muted(formatBytes(s.totalSizeBytes || 0));
        const noteStr = s.note ? `  ${theme.subtle(sanitizeText(s.note))}` : '';
        const idShort = sanitizeText(s.id || '');

        const row = compact
          ? `${ptr}${padRight(trigStr, s.pinned ? 16 : 8)} ${padRight(countStr, 5)} ${padRight(sizeStr, 8)} ${theme.text(idShort)}`
          : `${ptr}${padRight(timeStr, 17)} ${padRight(trigStr, 16)} ${padRight(countStr, 5)} ${padRight(sizeStr, 9)} ${isSel ? c.bold(theme.text(idShort)) : theme.text(idShort)}${noteStr}`;
        content.push(isSel ? paintSelectedRow(row, innerW) : truncateVisible(row, innerW));
      }
      while (content.length < 2 + bodyRows) content.push('');
    }

    content.push(ruleLine);
    const fullFooter =
      ` ${theme.keyCap(arrowKey)} ${theme.subtle('move')}  ` +
      `${theme.keyCap('Enter')} ${c.bold(theme.ok('Files'))}  ` +
      `${theme.keyCap('n')} ${theme.accent('New Checkpoint')}  ` +
      `${theme.keyCap('p')} ${theme.subtle('pin')}  ` +
      `${theme.keyCap('Esc')} ${theme.subtle('close')}`;
    const compactFooter = ` ${theme.keyCap(arrowKey)} ${theme.keyCap('Enter')} files ${theme.keyCap('n')} new ${theme.keyCap('p')} pin ${theme.keyCap('Esc')} close`;
    content.push(truncateVisible(visibleLength(fullFooter) <= innerW ? fullFooter : compactFooter, innerW));
  } else if (view === 'files') {
    const snap = bm?.activeSnapshot || {};
    const entries = Array.isArray(snap.entries) ? snap.entries : [];
    const skippedCount = Array.isArray(snap.skipped) ? snap.skipped.length : 0;
    const sel = entries.length > 0 ? Math.max(0, Math.min(bm?.selectedFile || 0, entries.length - 1)) : 0;

    title = c.bold(theme.accent(`Backup Files ${g.sep} ${sanitizeText(snap.id || '')}`));
    const notePart = snap.note ? ` ${g.sep} ${sanitizeText(snap.note)}` : '';
    const skipPart = skippedCount > 0 ? ` ${g.sep} ${skippedCount} skipped` : '';
    const headerText = ` ${formatTriggerBadges(snap)}  ${theme.muted(formatShortTimestamp(snap.createdAt))}  ${theme.subtle(`${entries.length} file(s)${skipPart}${notePart}`)}`;
    content.push(truncateVisible(headerText, innerW));
    content.push(ruleLine);

    if (entries.length === 0) {
      content.push(truncateVisible(`   ${theme.muted('This snapshot contains no backed-up files.')}`, innerW));
      while (content.length < 2 + bodyRows) content.push('');
    } else {
      visibleStart = computeScrollWindow(sel, bm?.fileScroll || 0, entries.length, bodyRows);
      const visible = entries.slice(visibleStart, visibleStart + bodyRows);
      visibleCount = visible.length;
      if (entries.length > bodyRows) {
        rightTitle = theme.muted(`${sel + 1}/${entries.length}`);
        scrollbar = { offset: visibleStart, visible: bodyRows, total: entries.length };
      }

      for (let i = 0; i < visible.length; i++) {
        const idx = visibleStart + i;
        const e = visible[i];
        const isSel = idx === sel;
        const ptr = isSel ? theme.accent(` ${icons.pointer} `) : '   ';
        const metaStr =
          e.kind === 'symlink'
            ? padRight(theme.warn('symlink'), 9)
            : padRight(theme.muted(formatBytes(e.sizeBytes || 0)), 9);
        const pathLabel = sanitizeText(e.path || '');
        const row = `${ptr}${metaStr} ${isSel ? c.bold(theme.text(pathLabel)) : theme.text(pathLabel)}`;
        content.push(isSel ? paintSelectedRow(row, innerW) : truncateVisible(row, innerW));
      }
      while (content.length < 2 + bodyRows) content.push('');
    }

    content.push(ruleLine);
    const fullFooter =
      ` ${theme.keyCap(arrowKey)} ${theme.subtle('move')}  ` +
      `${theme.keyCap('v')} ${theme.accent('Diff')}  ` +
      `${theme.keyCap('r')} ${theme.ok('Restore File')}  ` +
      `${theme.keyCap('R')} ${theme.warn('Restore All')}  ` +
      `${theme.keyCap('Bksp')} ${theme.subtle('back')}  ` +
      `${theme.keyCap('Esc')} ${theme.subtle('close')}`;
    const compactFooter = ` ${theme.keyCap('v')} diff ${theme.keyCap('r')} file ${theme.keyCap('R')} all ${theme.keyCap('Bksp')} back`;
    content.push(truncateVisible(visibleLength(fullFooter) <= innerW ? fullFooter : compactFooter, innerW));
  } else {
    // Diff view
    const diffLines = Array.isArray(bm?.diffLines) ? bm.diffLines : [];
    title = c.bold(theme.accent(`Backup Diff ${g.sep} ${sanitizeText(bm?.diffTitle || 'File')}`));
    const headerText = ` ${theme.subtle('Redacted unified diff vs live disk')}  ${theme.muted(sanitizeText(bm?.diffTargetPath || ''))}`;
    content.push(truncateVisible(headerText, innerW));
    content.push(ruleLine);

    maxScroll = Math.max(0, diffLines.length - bodyRows);
    const scrollOff = Math.max(0, Math.min(Math.floor(Number(bm?.diffScroll) || 0), maxScroll));
    visibleStart = scrollOff;
    if (diffLines.length === 0) {
      content.push(truncateVisible(`   ${theme.muted('(no differences)')}`, innerW));
    } else {
      const slice = diffLines.slice(scrollOff, scrollOff + bodyRows);
      visibleCount = slice.length;
      for (const dl of slice) {
        content.push(truncateVisible(' ' + String(dl ?? ''), innerW));
      }
      if (maxScroll > 0) {
        rightTitle = theme.muted(`${scrollOff + 1}-${Math.min(diffLines.length, scrollOff + bodyRows)}/${diffLines.length}`);
        scrollbar = { offset: scrollOff, visible: bodyRows, total: diffLines.length };
      }
    }
    while (content.length < 2 + bodyRows) content.push('');

    content.push(ruleLine);
    const diffFooterCandidates = [
      ` ${theme.keyCap(arrowKey)} ${theme.subtle('scroll')}  ` +
        `${theme.keyCap('c')} ${theme.subtle('copy')}  ` +
        `${theme.keyCap('r')} ${c.bold(theme.ok('Restore File'))}  ` +
        `${theme.keyCap('Bksp')} ${theme.subtle('back')}  ` +
        `${theme.keyCap('Esc')} ${theme.subtle('close')}`,
      ` ${theme.keyCap(arrowKey)} ${theme.subtle('scroll')}  ` +
        `${theme.keyCap('c')} ${theme.subtle('copy')}  ` +
        `${theme.keyCap('r')} ${theme.ok('restore')}  ` +
        `${theme.keyCap('Bksp')} ${theme.subtle('back')}`,
      ` ${theme.keyCap('c')} copy ${theme.keyCap('r')} restore ${theme.keyCap('Bksp')} back ${theme.keyCap('Esc')} close`,
    ];
    const diffFooter =
      diffFooterCandidates.find((cand) => visibleLength(cand) <= innerW) ||
      diffFooterCandidates[diffFooterCandidates.length - 1];
    content.push(truncateVisible(diffFooter, innerW));
  }

  if (meta && typeof meta === 'object') {
    meta.visibleStart = visibleStart;
    meta.visibleCount = visibleCount;
    meta.listStartOffset = listStartOffset;
    meta.maxScroll = maxScroll;
    meta.view = view;
  }

  const lines = renderBox({
    title,
    rightTitle,
    width: boxW,
    height: boxH,
    content: content.slice(0, innerH),
    focused: true,
    scrollbar,
  });

  return {
    lines,
    visibleStart,
    visibleCount,
    listStartOffset,
    maxScroll,
    view,
  };
}
