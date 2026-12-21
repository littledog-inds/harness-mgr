import { computeScrollWindow } from './primitives.js';
// Pure TUI renderer & state helpers for the Time Machine Backups & Restore modal (Issues #199, #646).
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
  stripAnsi,
  isColorEnabled,
  getIconMode,
  getUiGlyphs,
} from '../ansi.js';
import { formatBytes } from '../updater.js';
import {
  buildTimeMachineFooter,
  formatDeltaBadge,
  formatLocalShortTimestamp,
  formatTimeMachineTriggerBadges,
  getFilteredSnapshots,
  getVisibleBackupFiles,
  renderThreePaneBody,
} from './backup-explorer.js';

export { getFilteredSnapshots, getVisibleBackupFiles, BACKUP_FILTER_CHIPS } from './backup-explorer.js';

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
    view: 'snapshots', // 'snapshots' | 'files' | 'diff' | 'history'
    snapshots: Array.isArray(snapshots) ? snapshots : [],
    totalBlobBytes: Number.isFinite(Number(totalBlobBytes)) ? Number(totalBlobBytes) : 0,
    storeError: typeof storeError === 'string' && storeError.trim() ? storeError.trim() : null,
    scanErrors: Array.isArray(scanErrors) ? scanErrors : [],
    loading: Boolean(loading),
    selectedSnap: 0,
    snapScroll: 0,
    timelineFilter: 'all',
    snapshotDeltas: {},
    activeSnapshot: null,
    activeChangedMap: {},
    driftByPath: {},
    changedOnly: false,
    selectedFile: 0,
    fileScroll: 0,
    diffMode: 'vs-prev', // 'vs-prev' | 'vs-live'
    compareSnapId: null,
    diffTitle: '',
    diffTargetPath: null,
    diffLines: [],
    diffScroll: 0,
    diffLoading: false,
    historyPath: null,
    historyRevisions: [],
    selectedHistory: 0,
    historyScroll: 0,
    historyLoading: false,
    statusMessage: null,
    promptMode: null, // null | 'note' | 'export'
    promptBuffer: '',
    promptRedact: true,
    promptSnapshotId: null,
  };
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
  if (bm.view === 'history') {
    const revs = Array.isArray(bm.historyRevisions) ? bm.historyRevisions : [];
    if (revs.length === 0) return false;
    const prev = bm.selectedHistory || 0;
    const next = Math.max(0, Math.min(revs.length - 1, prev + step));
    bm.selectedHistory = next;
    return next !== prev;
  }
  if (bm.view === 'files') {
    const entries = getVisibleBackupFiles(bm);
    if (entries.length === 0) return false;
    const prev = bm.selectedFile || 0;
    const next = Math.max(0, Math.min(entries.length - 1, prev + step));
    bm.selectedFile = next;
    return next !== prev;
  }
  const snaps = getFilteredSnapshots(bm);
  if (snaps.length === 0) return false;
  const prev = bm.selectedSnap || 0;
  const next = Math.max(0, Math.min(snaps.length - 1, prev + step));
  bm.selectedSnap = next;
  return next !== prev;
}

function formatAge(isoStr, nowMs) {
  const then = Date.parse(isoStr || '');
  if (!Number.isFinite(then)) return 'never';
  const minutes = Math.max(0, Math.floor((nowMs - then) / 60_000));
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
}

function sliceVisibleSuffix(str, maxCols) {
  if (visibleLength(str) <= maxCols) return str;
  const ell = getUiGlyphs().ellipsis;
  const budget = Math.max(1, maxCols - visibleLength(ell));
  const segs =
    typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
      ? [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(str)].map((s) => s.segment)
      : [...str];
  let used = 0;
  const kept = [];
  for (let i = segs.length - 1; i >= 0; i--) {
    const w = visibleLength(segs[i]);
    if (used + w > budget) break;
    kept.push(segs[i]);
    used += w;
  }
  kept.reverse();
  return `${ell}${kept.join('')}`;
}

function renderBackupPromptLine(bm, innerW) {
  if (bm?.promptMode === 'note') {
    const val = sanitizeText(bm.promptBuffer || '');
    const prefix = ` ${theme.accent('Note:')} `;
    const hint = `  ${theme.muted('(Enter save, Esc cancel)')}`;
    const fixedW = visibleLength(prefix) + 1;
    const availWithHint = innerW - fixedW - visibleLength(hint);
    const showHint = availWithHint >= 12;
    const noteBudget = Math.max(4, showHint ? availWithHint : innerW - fixedW);
    const shownVal = sliceVisibleSuffix(val, noteBudget);
    return truncateVisible(`${prefix}${theme.text(shownVal)}${theme.accent('_')}${showHint ? hint : ''}`, innerW);
  }
  if (bm?.promptMode === 'export') {
    const val = sanitizeText(bm.promptBuffer || '');
    const modeTag = bm.promptRedact !== false ? theme.ok('[redacted]') : theme.warn('[plaintext]');
    const prefix = ` ${theme.accent('Export')} ${modeTag}${theme.accent(':')} `;
    const hint = ` ${theme.muted('(Tab mode, Enter go, Esc)')}`;
    const fixedW = visibleLength(prefix) + 1;
    const availWithHint = innerW - fixedW - visibleLength(hint);
    const showHint = availWithHint >= 12;
    const pathBudget = Math.max(4, showHint ? availWithHint : innerW - fixedW);
    const shownVal = sliceVisibleSuffix(val, pathBudget);
    return truncateVisible(`${prefix}${theme.text(shownVal)}${theme.accent('_')}${showHint ? hint : ''}`, innerW);
  }
  return null;
}

function renderCompactSinglePane(bm, view, innerW, bodyRows, isAscii) {
  const g = getUiGlyphs(isAscii);
  const content = [];
  let visibleStart = 0;
  let visibleCount = 0;
  let maxScroll = 0;
  let rightTitle = '';
  let scrollbar = null;

  if (view === 'snapshots') {
    const snaps = getFilteredSnapshots(bm);
    const sel = snaps.length > 0 ? Math.max(0, Math.min(bm?.selectedSnap || 0, snaps.length - 1)) : 0;
    if (bm?.loading) {
      content.push(truncateVisible(`   ${theme.subtle(`Loading backup snapshots${g.ellipsis}`)}`, innerW));
    } else if (bm?.storeError) {
      content.push(truncateVisible(`   ${theme.err(`Backup store unreadable: ${sanitizeText(bm.storeError)}`)}`, innerW));
    } else if (snaps.length === 0) {
      content.push(truncateVisible(`   ${theme.muted('No backup snapshots yet.')}`, innerW));
    } else {
      visibleStart = computeScrollWindow(sel, snaps.length, bodyRows, bm?.snapScroll || 0).scrollStart;
      const visible = snaps.slice(visibleStart, visibleStart + bodyRows);
      visibleCount = visible.length;
      if (snaps.length > bodyRows) {
        rightTitle = theme.muted(`${sel + 1}/${snaps.length}`);
        scrollbar = { offset: visibleStart, visible: bodyRows, total: snaps.length };
      }
      for (let i = 0; i < visible.length; i++) {
        const idx = visibleStart + i;
        const s = visible[i];
        const isSel = idx === sel;
        const ptr = isSel ? theme.accent(` ${icons.pointer} `) : '   ';
        const trigStr = formatTimeMachineTriggerBadges(s, isAscii);
        const deltaStr = bm?.snapshotDeltas?.[s.id]?.delta ? ` ${formatDeltaBadge(bm.snapshotDeltas[s.id].delta)}` : '';
        const idRaw = sanitizeText(s.id || '');
        const dashIdx = idRaw.lastIndexOf('-');
        const idShown = innerW < 68 && dashIdx >= 0 ? idRaw.slice(dashIdx + 1) : idRaw;
        const row = `${ptr}${theme.muted(formatLocalShortTimestamp(s.createdAt, false))} ${trigStr}${deltaStr} ${theme.text(idShown)}`;
        content.push(isSel ? paintSelectedRow(row, innerW) : truncateVisible(row, innerW));
      }
    }
  } else if (view === 'files') {
    const entries = getVisibleBackupFiles(bm);
    const sel = entries.length > 0 ? Math.max(0, Math.min(bm?.selectedFile || 0, entries.length - 1)) : 0;
    if (entries.length === 0) {
      content.push(truncateVisible(`   ${theme.muted('No files to display.')}`, innerW));
    } else {
      visibleStart = computeScrollWindow(sel, entries.length, bodyRows, bm?.fileScroll || 0).scrollStart;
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
        const catTag = e._cat === 'shell-profile' ? `${theme.accent('[shell]')} ` : '';
        const metaStr = e.kind === 'symlink' ? padRight(theme.warn('symlink'), 9) : padRight(theme.muted(formatBytes(e.sizeBytes || 0)), 9);
        const row = `${ptr}${metaStr} ${catTag}${isSel ? c.bold(theme.text(sanitizeText(e.path || ''))) : theme.text(sanitizeText(e.path || ''))}`;
        content.push(isSel ? paintSelectedRow(row, innerW) : truncateVisible(row, innerW));
      }
    }
  } else if (view === 'history') {
    const revs = Array.isArray(bm?.historyRevisions) ? bm.historyRevisions : [];
    const sel = revs.length > 0 ? Math.max(0, Math.min(bm?.selectedHistory || 0, revs.length - 1)) : 0;
    if (revs.length === 0) {
      content.push(truncateVisible(`   ${theme.muted('No recorded file revisions.')}`, innerW));
    } else {
      visibleStart = computeScrollWindow(sel, revs.length, bodyRows, bm?.historyScroll || 0).scrollStart;
      const visible = revs.slice(visibleStart, visibleStart + bodyRows);
      visibleCount = visible.length;
      for (let i = 0; i < visible.length; i++) {
        const idx = visibleStart + i;
        const r = visible[i];
        const isSel = idx === sel;
        const ptr = isSel ? theme.accent(` ${icons.pointer} `) : '   ';
        const row = `${ptr}${theme.muted(formatLocalShortTimestamp(r.createdAt, true))} ${theme.text(sanitizeText(r.snapshotId || ''))} ${theme.subtle(sanitizeText(r.status || ''))}`;
        content.push(isSel ? paintSelectedRow(row, innerW) : truncateVisible(row, innerW));
      }
    }
  } else {
    const diffLines = Array.isArray(bm?.diffLines) ? bm.diffLines : [];
    maxScroll = Math.max(0, diffLines.length - bodyRows);
    const scrollOff = Math.max(0, Math.min(Math.floor(Number(bm?.diffScroll) || 0), maxScroll));
    visibleStart = scrollOff;
    if (diffLines.length === 0) {
      content.push(truncateVisible(`   ${theme.muted('(no differences)')}`, innerW));
    } else {
      const slice = diffLines.slice(scrollOff, scrollOff + bodyRows);
      visibleCount = slice.length;
      const colorOn = isColorEnabled();
      for (const dl of slice) {
        const raw = String(dl ?? '');
        content.push(truncateVisible(' ' + (colorOn ? raw : stripAnsi(raw)), innerW));
      }
      if (maxScroll > 0) {
        rightTitle = theme.muted(`${scrollOff + 1}-${Math.min(diffLines.length, scrollOff + bodyRows)}/${diffLines.length}`);
        scrollbar = { offset: scrollOff, visible: bodyRows, total: diffLines.length };
      }
    }
  }
  while (content.length < bodyRows) content.push('');
  return { content: content.slice(0, bodyRows), visibleStart, visibleCount, maxScroll, rightTitle, scrollbar };
}

/**
 * Pure renderer for the Time Machine Backups & Restore modal overlay.
 * Returns `{ lines, visibleStart, visibleCount, listStartOffset, maxScroll, view }`.
 */
export function renderBackupModal(bm, totalW, totalH, meta = null, progress = '') {
  const safeW = Math.max(36, Math.floor(Number(totalW) || 80));
  const safeH = Math.max(10, Math.floor(Number(totalH) || 24));
  const boxW = Math.min(safeW, Math.max(Math.min(78, safeW), Math.min(126, safeW - 2)));
  const boxH = Math.min(safeH, Math.max(Math.min(12, safeH), Math.min(34, safeH - 2)));
  const innerW = Math.max(16, boxW - 2);
  const innerH = Math.max(4, boxH - 2);
  const isAscii = getIconMode() === 'ascii';
  const g = getUiGlyphs(isAscii);
  const hChar = isAscii ? '-' : BOX.h;
  const ruleLine = ' ' + theme.border(hChar.repeat(Math.max(1, innerW - 2)));

  const view = bm?.view === 'files' || bm?.view === 'diff' || bm?.view === 'history' ? bm.view : 'snapshots';
  const bodyRows = Math.max(1, innerH - 4);
  const allSnaps = Array.isArray(bm?.snapshots) ? bm.snapshots : [];
  const lastAuto = allSnaps.find(
    (s) => s.trigger === 'auto:periodic' && (!bm?.autoBackupScope || !s.scope || s.scope === bm.autoBackupScope)
  );
  const scanErrCount = Array.isArray(bm?.scanErrors) ? bm.scanErrors.length : 0;
  const scanWarnTag = scanErrCount > 0 ? `  ${theme.warn(`(${scanErrCount} unreadable)`)}` : '';
  const autoState = bm?.autoBackupEnabled === false ? 'OFF' : 'ON';
  const headerText = ` ${theme.subtle(`Auto-backup: ${autoState} ${g.sep} last ${formatAge(lastAuto?.createdAt, Date.now())} ${g.sep} ${allSnaps.length} snapshot${allSnaps.length === 1 ? '' : 's'} ${g.sep} ${formatBytes(bm?.totalBlobBytes || 0)}`)}${scanWarnTag}`;

  const useThreePane = boxW >= 76 && boxH >= 20;
  const title = c.bold(theme.accent(`Backups & Restore ${g.sep} Time Machine`));
  let rightTitle = '';
  let visibleStart = 0;
  let visibleCount = 0;
  let maxScroll = 0;
  let scrollbar = null;
  const content = [truncateVisible(headerText, innerW), ruleLine];

  let listStartOffset = 3;
  let colOffset = 0;
  let paneWidth = 0;
  if (useThreePane) {
    const built = renderThreePaneBody(bm, innerW, bodyRows, isAscii);
    content.push(...built.lines);
    visibleStart = built.visibleStart;
    visibleCount = built.visibleCount;
    maxScroll = built.maxScroll;
    listStartOffset = built.listStartOffset;
    colOffset = built.colOffset;
    paneWidth = built.paneWidth;
  } else {
    const compact = renderCompactSinglePane(bm, view, innerW, bodyRows, isAscii);
    content.push(...compact.content);
    visibleStart = compact.visibleStart;
    visibleCount = compact.visibleCount;
    maxScroll = compact.maxScroll;
    rightTitle = compact.rightTitle;
    scrollbar = compact.scrollbar;
  }

  content.push(ruleLine);
  content.push(progress || renderBackupPromptLine(bm, innerW) || buildTimeMachineFooter(bm, innerW, g.arrowsUD));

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

  return { lines, visibleStart, visibleCount, listStartOffset, colOffset, paneWidth, maxScroll, view };
}
