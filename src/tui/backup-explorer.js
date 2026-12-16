// Pure 3-pane Time Machine TUI renderer & state helpers (Issue #646).
// Zero filesystem or network I/O; responsive down to 80x24; respects NO_COLOR, --ascii, and all TUI themes.

import { computeScrollWindow } from './primitives.js';
import {
  c,
  theme,
  BOX,
  icons,
  padRight,
  truncateVisible,
  visibleLength,
  paintSelectedRow,
  sanitizeText,
  stripAnsi,
  isColorEnabled,
  getIconMode,
  getUiGlyphs,
} from '../ansi.js';
import { formatBytes } from '../updater.js';
import {
  classifyBackupEntryCategory,
  classifyTriggerFamily,
  normalizeCatalogPathKey,
} from '../backup-catalog-helpers.js';

export const BACKUP_FILTER_CHIPS = Object.freeze([
  { id: 'all', label: 'All' },
  { id: 'manual', label: 'Manual' },
  { id: 'auto', label: 'Auto' },
  { id: 'pre-op', label: 'Pre-op' },
  { id: 'shell-profile', label: 'Shell' },
]);

/**
 * Format an ISO timestamp in local time (`MM-DD HH:MM` compact or `YYYY-MM-DD HH:MM`).
 *
 * @param {string | null | undefined} isoStr
 * @param {boolean} [shortDate]
 * @returns {string}
 */
export function formatLocalShortTimestamp(isoStr, shortDate = false) {
  const safe = sanitizeText(isoStr || '');
  const ms = Date.parse(safe);
  if (!Number.isFinite(ms)) {
    if (safe.length >= 16) return safe.slice(0, 16).replace('T', ' ');
    return safe || getUiGlyphs().dash;
  }
  const d = new Date(ms);
  const pad2 = (n) => String(n).padStart(2, '0');
  if (shortDate) {
    return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * Render trigger and pin badges (preserves `[pinned]` for compatibility while adding `★` / `*`).
 *
 * @param {any} snap
 * @param {boolean} [isAscii]
 * @returns {string}
 */
export function formatTimeMachineTriggerBadges(snap, isAscii = getIconMode() === 'ascii') {
  const fam = classifyTriggerFamily(snap?.trigger);
  const kind =
    fam === 'manual'
      ? theme.accent('[manual]')
      : fam === 'auto'
        ? theme.muted('[auto]')
        : fam === 'pre-restore'
          ? theme.warn('[pre-restore]')
          : theme.warn('[pre-op]');
  if (!snap?.pinned) return kind;
  const star = isAscii ? '*' : '★';
  return `${kind}${theme.ok(`${star}[pinned]`)}`;
}

/**
 * Format `+A ~M -D` delta badge for a snapshot relative to its predecessor.
 *
 * @param {{ added?: number, modified?: number, symlinkChanged?: number, removed?: number } | null | undefined} delta
 * @returns {string}
 */
export function formatDeltaBadge(delta) {
  if (!delta || typeof delta !== 'object') return '';
  const a = Number(delta.added) || 0;
  const m = (Number(delta.modified) || 0) + (Number(delta.symlinkChanged) || 0);
  const d = Number(delta.removed) || 0;
  if (a === 0 && m === 0 && d === 0) return theme.muted('=');
  const parts = [];
  if (a > 0) parts.push(theme.ok(`+${a}`));
  if (m > 0) parts.push(theme.warn(`~${m}`));
  if (d > 0) parts.push(theme.err(`-${d}`));
  return parts.join(' ');
}

/**
 * Return the snapshots visible under the current `bm.timelineFilter`.
 *
 * @param {any} bm
 * @returns {any[]}
 */
export function getFilteredSnapshots(bm) {
  const all = Array.isArray(bm?.snapshots) ? bm.snapshots : [];
  const filter = bm?.timelineFilter || 'all';
  if (filter === 'all') return all;
  return all.filter((s) => {
    if (filter === 'shell-profile') {
      const meta = bm?.snapshotDeltas?.[s.id];
      if (meta?.hasShellProfile || meta?.hasShellProfileChanges) return true;
      if (Array.isArray(s.categories) && s.categories.includes('shell-profile')) return true;
      if (Array.isArray(s.entries) && s.entries.some((e) => classifyBackupEntryCategory(e) === 'shell-profile')) return true;
      return false;
    }
    const fam = classifyTriggerFamily(s?.trigger);
    if (filter === 'pre-op') return fam === 'pre-op' || fam === 'pre-restore';
    return fam === filter;
  });
}

/**
 * Return the file entries visible in the Files pane (respecting `bm.changedOnly` and enriching with category/status/drift).
 *
 * @param {any} bm
 * @returns {any[]}
 */
export function getVisibleBackupFiles(bm) {
  const snap = bm?.activeSnapshot;
  const raw = Array.isArray(snap?.entries) ? snap.entries : [];
  const changedMap = bm?.activeChangedMap && typeof bm.activeChangedMap === 'object' ? bm.activeChangedMap : {};
  const driftMap = bm?.driftByPath && typeof bm.driftByPath === 'object' ? bm.driftByPath : {};
  const enriched = raw.map((e) => {
    const key = normalizeCatalogPathKey(e?.path || '');
    const status = changedMap[key] || null;
    const category = classifyBackupEntryCategory(e);
    const drift = driftMap[key] || null;
    return { ...e, _cat: category, _status: status, _drift: drift };
  });
  if (!bm?.changedOnly) return enriched;
  const onlyChanged = enriched.filter((e) => e._status && e._status !== 'identical');
  return onlyChanged;
}

function renderFilterChipsLine(bm, width) {
  const active = bm?.timelineFilter || 'all';
  const chips = BACKUP_FILTER_CHIPS.map((ch) =>
    ch.id === active ? c.bold(theme.accent(`[${ch.label}]`)) : theme.muted(ch.label)
  ).join(' ');
  const modeLabel =
    bm?.compareSnapId
      ? theme.warn(`cmp:${sanitizeText(bm.compareSnapId).slice(0, 12)}`)
      : bm?.diffMode === 'vs-live'
        ? theme.accent('vs live')
        : theme.ok('vs prev');
  const line = ` ${theme.subtle('Filter:')} ${chips}  ${theme.subtle('|')} ${theme.subtle('Diff:')} ${modeLabel}`;
  return truncateVisible(line, width);
}

function buildTimelinePaneRows(bm, paneW, paneH, isAscii) {
  const g = getUiGlyphs(isAscii);
  const snaps = getFilteredSnapshots(bm);
  const focused = bm?.view === 'snapshots';
  const sel = snaps.length > 0 ? Math.max(0, Math.min(bm?.selectedSnap || 0, snaps.length - 1)) : 0;
  const filterTag = bm?.timelineFilter && bm.timelineFilter !== 'all' ? ` [${bm.timelineFilter}]` : '';
  const heading = focused
    ? c.bold(theme.accent(`Timeline (${snaps.length})${filterTag}`))
    : theme.muted(`Timeline (${snaps.length})${filterTag}`);
  const rows = [truncateVisible(` ${heading}`, paneW)];
  const bodyH = Math.max(1, paneH - 1);

  let visibleStart = 0;
  let visibleCount = 0;
  if (bm?.loading) {
    rows.push(truncateVisible(`  ${theme.subtle(`Loading snapshots${g.ellipsis}`)}`, paneW));
  } else if (bm?.storeError) {
    rows.push(truncateVisible(`  ${theme.err('Backup store unreadable:')}`, paneW));
    if (bodyH >= 2) rows.push(truncateVisible(`  ${theme.err(sanitizeText(bm.storeError))}`, paneW));
  } else if (snaps.length === 0) {
    const scanErrCount = Array.isArray(bm?.scanErrors) ? bm.scanErrors.length : 0;
    if (scanErrCount > 0 && (!bm?.timelineFilter || bm.timelineFilter === 'all')) {
      rows.push(truncateVisible(`  ${theme.warn(`${scanErrCount} unreadable/corrupt manifest(s)`)}`, paneW));
      if (bodyH >= 2) {
        const firstErr = sanitizeText(bm.scanErrors[0]?.error || bm.scanErrors[0]?.path || 'corrupt manifest');
        rows.push(truncateVisible(`  ${theme.muted(`First: ${firstErr}`)}`, paneW));
      }
    } else {
      const emptyMsg = bm?.timelineFilter && bm.timelineFilter !== 'all'
        ? `No snapshots match [${bm.timelineFilter}]. Press f.`
        : 'No backup snapshots yet. Press n.';
      rows.push(truncateVisible(`  ${theme.muted(emptyMsg)}`, paneW));
    }
  } else {
    visibleStart = computeScrollWindow(sel, snaps.length, bodyH, bm?.snapScroll || 0).scrollStart;
    const slice = snaps.slice(visibleStart, visibleStart + bodyH);
    visibleCount = slice.length;
    const shortDate = paneW < 34;
    for (let i = 0; i < slice.length; i++) {
      const idx = visibleStart + i;
      const s = slice[i];
      const isSel = idx === sel;
      const ptr = isSel ? (focused ? theme.accent(`${icons.pointer} `) : theme.muted(`${icons.pointer} `)) : '  ';
      const cmpTag = bm?.compareSnapId && bm.compareSnapId === s.id ? theme.warn('[A]') : '';
      const timeStr = theme.muted(formatLocalShortTimestamp(s.createdAt, shortDate));
      const trigStr = formatTimeMachineTriggerBadges(s, isAscii);
      const idRaw = sanitizeText(s.id || '');
      const dashIdx = idRaw.lastIndexOf('-');
      const shortId = dashIdx >= 0 ? idRaw.slice(dashIdx + 1) : idRaw.slice(-8);
      const idTag = shortId ? ` ${theme.subtle(shortId)}` : '';
      const deltaMeta = bm?.snapshotDeltas?.[s.id];
      const deltaStr = deltaMeta?.delta ? ` ${formatDeltaBadge(deltaMeta.delta)}` : '';
      const shellDot = deltaMeta?.hasShellProfileChanges ? ` ${theme.accent('[sh]')}` : '';
      const row = `${ptr}${cmpTag}${timeStr} ${trigStr}${idTag}${deltaStr}${shellDot}`;
      rows.push(isSel && focused ? paintSelectedRow(row, paneW) : truncateVisible(row, paneW));
    }
  }
  while (rows.length < paneH) rows.push('');
  return { rows: rows.slice(0, paneH), visibleStart, visibleCount };
}

function formatEntryStatusTag(status) {
  if (status === 'added') return theme.ok('+');
  if (status === 'removed') return theme.err('-');
  if (status === 'symlink-changed') return theme.accent('L');
  if (status === 'modified') return theme.warn('~');
  return theme.muted(' ');
}

function formatDriftTag(drift) {
  if (drift === 'changed') return theme.warn(' [drifted]');
  if (drift === 'missing') return theme.err(' [missing]');
  if (drift === 'in-sync') return theme.ok(' [synced]');
  return '';
}

function buildFilesOrHistoryPaneRows(bm, paneW, paneH, isAscii) {
  const g = getUiGlyphs(isAscii);
  if (bm?.view === 'history') {
    const revs = Array.isArray(bm?.historyRevisions) ? bm.historyRevisions : [];
    const sel = revs.length > 0 ? Math.max(0, Math.min(bm?.selectedHistory || 0, revs.length - 1)) : 0;
    const hTitle = `History ${g.sep} ${sanitizeText(bm?.historyPath || 'file')} (${revs.length})`;
    const rows = [truncateVisible(` ${c.bold(theme.accent(hTitle))}`, paneW)];
    const bodyH = Math.max(1, paneH - 1);
    let visibleStart = 0;
    let visibleCount = 0;
    if (bm?.historyLoading) {
      rows.push(truncateVisible(`  ${theme.subtle(`Loading history${g.ellipsis}`)}`, paneW));
    } else if (revs.length === 0) {
      rows.push(truncateVisible(`  ${theme.muted('No recorded revisions for this file.')}`, paneW));
    } else {
      visibleStart = computeScrollWindow(sel, revs.length, bodyH, bm?.historyScroll || 0).scrollStart;
      visibleCount = Math.min(bodyH, revs.length - visibleStart);
      for (let i = 0; i < visibleCount; i++) {
        const idx = visibleStart + i;
        const r = revs[idx];
        const isSel = idx === sel;
        const ptr = isSel ? theme.accent(`${icons.pointer} `) : '  ';
        const st = formatEntryStatusTag(r.status);
        const ts = theme.muted(formatLocalShortTimestamp(r.createdAt, true));
        const idShort = theme.text(sanitizeText(r.snapshotId || '').slice(0, 15));
        const sz = theme.muted(formatBytes(r.sizeBytes || 0));
        const row = `${ptr}${st} ${ts} ${idShort} ${sz}`;
        rows.push(isSel ? paintSelectedRow(row, paneW) : truncateVisible(row, paneW));
      }
    }
    while (rows.length < paneH) rows.push('');
    return { rows: rows.slice(0, paneH), visibleStart, visibleCount };
  }

  const focused = bm?.view === 'files';
  const entries = getVisibleBackupFiles(bm);
  const sel = entries.length > 0 ? Math.max(0, Math.min(bm?.selectedFile || 0, entries.length - 1)) : 0;
  const filterBadge = bm?.changedOnly ? '[changed]' : '[all]';
  const snapId = sanitizeText(bm?.activeSnapshot?.id || bm?.snapshots?.[bm?.selectedSnap || 0]?.id || '');
  const headingText = `Files ${filterBadge} (${entries.length})${snapId ? ` ${g.sep} ${snapId.slice(0, 15)}` : ''}`;
  const rows = [truncateVisible(` ${focused ? c.bold(theme.accent(headingText)) : theme.muted(headingText)}`, paneW)];
  const bodyH = Math.max(1, paneH - 1);
  let visibleStart = 0;
  let visibleCount = 0;

  if (!bm?.activeSnapshot) {
    rows.push(truncateVisible(`  ${theme.muted('Press Enter to inspect files at this snapshot.')}`, paneW));
  } else if (entries.length === 0) {
    const msg = bm?.changedOnly ? 'No files changed in this snapshot. Press c for all.' : 'Snapshot contains no files.';
    rows.push(truncateVisible(`  ${theme.muted(msg)}`, paneW));
  } else {
    visibleStart = computeScrollWindow(sel, entries.length, bodyH, bm?.fileScroll || 0).scrollStart;
    visibleCount = Math.min(bodyH, entries.length - visibleStart);
    for (let i = 0; i < visibleCount; i++) {
      const idx = visibleStart + i;
      const e = entries[idx];
      const isSel = idx === sel;
      const ptr = isSel ? (focused ? theme.accent(`${icons.pointer} `) : theme.muted(`${icons.pointer} `)) : '  ';
      const st = formatEntryStatusTag(e._status);
      const catTag = e._cat === 'shell-profile' ? `${theme.accent('[shell]')} ` : '';
      const driftTag = formatDriftTag(e._drift);
      const pathStr = sanitizeText(e.path || '');
      const row = `${ptr}${st} ${catTag}${isSel ? c.bold(theme.text(pathStr)) : theme.text(pathStr)}${driftTag}`;
      rows.push(isSel && focused ? paintSelectedRow(row, paneW) : truncateVisible(row, paneW));
    }
  }
  while (rows.length < paneH) rows.push('');
  return { rows: rows.slice(0, paneH), visibleStart, visibleCount };
}

function buildDiffPaneRows(bm, paneW, paneH, isAscii) {
  const g = getUiGlyphs(isAscii);
  const focused = bm?.view === 'diff';
  const diffLines = Array.isArray(bm?.diffLines) ? bm.diffLines : [];
  const modeStr = bm?.compareSnapId
    ? `vs ${sanitizeText(bm.compareSnapId).slice(0, 15)}`
    : bm?.diffMode === 'vs-live'
      ? 'vs live'
      : 'vs prev';
  const titleStr = `Diff (${modeStr})${bm?.diffTitle ? ` ${g.sep} ${sanitizeText(bm.diffTitle)}` : ''}`;
  const rows = [truncateVisible(` ${focused ? c.bold(theme.accent(titleStr)) : theme.muted(titleStr)}`, paneW)];
  const bodyH = Math.max(1, paneH - 1);
  const maxScroll = Math.max(0, diffLines.length - bodyH);
  const scrollOff = Math.max(0, Math.min(Math.floor(Number(bm?.diffScroll) || 0), maxScroll));

  if (bm?.diffLoading) {
    rows.push(truncateVisible(`  ${theme.subtle(`Computing redacted diff${g.ellipsis}`)}`, paneW));
  } else if (diffLines.length === 0) {
    rows.push(truncateVisible(`  ${theme.muted('Select a file to preview redacted diff (m toggles vs prev / vs live).')}`, paneW));
  } else {
    const colorOn = isColorEnabled();
    for (const dl of diffLines.slice(scrollOff, scrollOff + bodyH)) {
      const raw = String(dl ?? '');
      rows.push(truncateVisible(' ' + (colorOn ? raw : stripAnsi(raw)), paneW));
    }
  }
  while (rows.length < paneH) rows.push('');
  return { rows: rows.slice(0, paneH), maxScroll, visibleStart: scrollOff, visibleCount: Math.min(bodyH, diffLines.length) };
}

/**
 * Render the responsive 3-pane Time Machine body (wide: Left Timeline | Right Files+Diff;
 * medium including 80x24: Top Timeline|Files + Bottom Diff).
 *
 * @param {any} bm
 * @param {number} innerW
 * @param {number} bodyRows
 * @param {boolean} isAscii
 */
export function renderThreePaneBody(bm, innerW, bodyRows, isAscii) {
  const vChar = isAscii ? '|' : BOX.v;
  const hChar = isAscii ? '-' : BOX.h;
  const dividerV = theme.border(vChar);
  const lines = [renderFilterChipsLine(bm, innerW)];
  const availH = Math.max(4, bodyRows - 1);

  if (innerW >= 102) {
    const leftW = Math.max(46, Math.min(54, Math.floor(innerW * 0.45)));
    const rightW = Math.max(24, innerW - leftW - 1);
    const topRightH = Math.max(3, Math.floor((availH - 1) * 0.44));
    const botRightH = Math.max(3, availH - 1 - topRightH);

    const tl = buildTimelinePaneRows(bm, leftW, availH, isAscii);
    const filesRes = buildFilesOrHistoryPaneRows(bm, rightW, topRightH, isAscii);
    const diffRes = buildDiffPaneRows(bm, rightW, botRightH, isAscii);
    const rightRows = [...filesRes.rows, theme.border(hChar.repeat(rightW)), ...diffRes.rows];

    for (let r = 0; r < availH; r++) {
      const leftCell = padRight(truncateVisible(tl.rows[r] || '', leftW), leftW);
      const rightCell = truncateVisible(rightRows[r] || '', rightW);
      lines.push(truncateVisible(`${leftCell}${dividerV}${rightCell}`, innerW));
    }
    const isRightPane = bm?.view === 'files' || bm?.view === 'history';
    return {
      lines: lines.slice(0, bodyRows),
      maxScroll: bm?.view === 'diff' ? diffRes.maxScroll : 0,
      visibleStart: bm?.view === 'diff' ? diffRes.visibleStart : isRightPane ? filesRes.visibleStart : tl.visibleStart,
      visibleCount: bm?.view === 'diff' ? diffRes.visibleCount : isRightPane ? filesRes.visibleCount : tl.visibleCount,
      listStartOffset: 5, // border(1) + header(1) + rule(1) + filter bar(1) + pane title(1)
      colOffset: isRightPane ? leftW + 1 : 0,
      paneWidth: isRightPane ? rightW : leftW,
    };
  }

  // Medium layout (down to 80x24): Top [Timeline | Files] + Bottom [Diff]
  const topH = Math.max(3, Math.floor((availH - 1) * 0.48));
  const botH = Math.max(3, availH - 1 - topH);
  const leftW = Math.max(24, Math.min(innerW - 21, Math.max(46, Math.floor((innerW - 1) * 0.56))));
  const rightW = Math.max(20, innerW - leftW - 1);

  const tl = buildTimelinePaneRows(bm, leftW, topH, isAscii);
  const filesRes = buildFilesOrHistoryPaneRows(bm, rightW, topH, isAscii);
  const diffRes = buildDiffPaneRows(bm, innerW, botH, isAscii);

  for (let r = 0; r < topH; r++) {
    const leftCell = padRight(truncateVisible(tl.rows[r] || '', leftW), leftW);
    const rightCell = truncateVisible(filesRes.rows[r] || '', rightW);
    lines.push(truncateVisible(`${leftCell}${dividerV}${rightCell}`, innerW));
  }
  lines.push(theme.border(hChar.repeat(innerW)));
  for (const dr of diffRes.rows) lines.push(truncateVisible(dr, innerW));

  const isRightPane = bm?.view === 'files' || bm?.view === 'history';
  return {
    lines: lines.slice(0, bodyRows),
    maxScroll: bm?.view === 'diff' ? diffRes.maxScroll : 0,
    visibleStart: bm?.view === 'diff' ? diffRes.visibleStart : isRightPane ? filesRes.visibleStart : tl.visibleStart,
    visibleCount: bm?.view === 'diff' ? diffRes.visibleCount : isRightPane ? filesRes.visibleCount : tl.visibleCount,
    listStartOffset: 5,
    colOffset: isRightPane ? leftW + 1 : 0,
    paneWidth: isRightPane ? rightW : leftW,
  };
}

/**
 * Build context-sensitive footer line for the Time Machine modal.
 * Keeps every view within the TUI modal footer budget (<= 4 hint groups + Esc).
 *
 * @param {any} bm
 * @param {number} innerW
 * @param {string} [_arrowKey]
 * @returns {string}
 */
export function buildTimeMachineFooter(bm, innerW, _arrowKey) {
  const view = bm?.view || 'snapshots';
  /** @type {string[]} */
  let candidates;
  if (view === 'diff') {
    candidates = [
      ` ${theme.keyCap('[/]')} ${theme.subtle('step')}  ${theme.keyCap('m')}/${theme.keyCap('c')} ${theme.accent('mode/copy')}  ${theme.keyCap('r')} ${c.bold(theme.ok('Restore File'))}  ${theme.keyCap('Bksp')} ${theme.subtle('back')}  ${theme.keyCap('Esc')}`,
      ` ${theme.keyCap('m')}/${theme.keyCap('c')} ${theme.accent('mode/copy')}  ${theme.keyCap('r')} ${c.bold(theme.ok('Restore File'))}  ${theme.keyCap('Bksp')} ${theme.subtle('back')}  ${theme.keyCap('Esc')}`,
      ` ${theme.keyCap('r')} ${theme.ok('Restore File')}  ${theme.keyCap('Bksp')} ${theme.subtle('back')}  ${theme.keyCap('Esc')}`,
    ];
  } else if (view === 'history') {
    candidates = [
      ` ${theme.keyCap('Enter')} ${theme.accent('jump')}  ${theme.keyCap('m')} ${theme.subtle('mode')}  ${theme.keyCap('r')} ${theme.ok('Restore File')}  ${theme.keyCap('H')}/${theme.keyCap('Bksp')} ${theme.subtle('back')}  ${theme.keyCap('Esc')}`,
      ` ${theme.keyCap('Enter')} ${theme.accent('jump')}  ${theme.keyCap('r')} ${theme.ok('Restore File')}  ${theme.keyCap('Bksp')} ${theme.subtle('back')}  ${theme.keyCap('Esc')}`,
    ];
  } else if (view === 'files') {
    candidates = [
      ` ${theme.keyCap('r')} ${theme.ok('Restore File')}  ${theme.keyCap('R')} ${theme.warn('Restore All')}  ${theme.keyCap('c')}/${theme.keyCap('H')}/${theme.keyCap('m')} ${theme.accent('chg/hist/mode')}  ${theme.keyCap('[/]')}/${theme.keyCap('u')} ${theme.subtle('step/undo')}  ${theme.keyCap('Esc')}`,
      ` ${theme.keyCap('r')} ${theme.ok('Restore File')}  ${theme.keyCap('R')} ${theme.warn('Restore All')}  ${theme.keyCap('H')} ${theme.accent('hist')}  ${theme.keyCap('Bksp')} ${theme.subtle('back')}  ${theme.keyCap('Esc')}`,
      ` ${theme.keyCap('r')} ${theme.ok('file')}  ${theme.keyCap('R')} ${theme.warn('all')}  ${theme.keyCap('Bksp')} ${theme.subtle('back')}  ${theme.keyCap('Esc')}`,
    ];
  } else {
    // Timeline view: preserves `New Checkpoint` (#261), `p pin` (#259, #1022), and <= 4 footer items (#755).
    candidates = [
      ` ${theme.keyCap('Enter')} ${c.bold(theme.ok('Files'))}  ${theme.keyCap('n')} ${theme.accent('New Checkpoint')}  ${theme.keyCap('p')} ${theme.subtle('pin')}  ${theme.keyCap('f')}/${theme.keyCap('u')} ${theme.subtle('filter/undo')}  ${theme.keyCap('Esc')}`,
      ` ${theme.keyCap('Enter')} ${c.bold(theme.ok('Files'))}  ${theme.keyCap('n')} ${theme.accent('New Checkpoint')}  ${theme.keyCap('p')} ${theme.subtle('pin')}  ${theme.keyCap('Esc')}`,
      ` ${theme.keyCap('Enter')} ${theme.ok('files')}  ${theme.keyCap('n')} ${theme.accent('new')}  ${theme.keyCap('p')} ${theme.subtle('pin')}  ${theme.keyCap('Esc')}`,
    ];
  }
  const picked = candidates.find((cand) => visibleLength(cand) <= innerW) || candidates[candidates.length - 1];
  return truncateVisible(picked, innerW);
}
