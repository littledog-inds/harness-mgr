// Selectable Activity & Notices modal (`N`) renderer, deduplication, mouse, and bug-report helpers (#255, #864).

import {
  c,
  theme,
  icons,
  BOX,
  padRight,
  visibleLength,
  truncateVisible,
  wrapText,
  sanitizeText,
  renderBox,
  getIconMode,
  getUiGlyphs,
  paintSelectedRow,
} from '../ansi.js';
import { redactActivityText } from '../activity-log.js';
import { noticeLevelToOutcome } from './actions/activity.js';

const DEDUPE_TIME_TOLERANCE_MS = 5000;

/**
 * Map a persisted activity-log outcome to a notice severity level.
 *
 * @param {unknown} outcome
 * @returns {'error' | 'warn' | 'ok' | 'info'}
 */
export function outcomeToNoticeLevel(outcome) {
  const norm = typeof outcome === 'string' ? outcome.trim().toLowerCase() : '';
  if (norm === 'failed') return 'error';
  if (norm === 'warn' || norm === 'cancelled') return 'warn';
  if (norm === 'ok') return 'ok';
  return 'info';
}

function toTimestampMs(ts) {
  if (ts instanceof Date) return ts.getTime();
  if (typeof ts === 'number') return Number.isFinite(ts) ? ts : NaN;
  if (typeof ts === 'string' && ts.trim()) return Date.parse(ts);
  return NaN;
}

function toIsoTimestamp(ts) {
  const ms = toTimestampMs(ts);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
}

function formatNoticeTimestamp(ts) {
  if (ts === null || ts === undefined || ts === '') return '--:--:--';
  if (typeof ts === 'string' && /^\d{2}:\d{2}:\d{2}$/.test(ts.trim())) {
    return ts.trim();
  }
  const d = ts instanceof Date ? ts : new Date(ts);
  if (!Number.isFinite(d.getTime())) return '--:--:--';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function formatSavedActivityTimestamp(iso) {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '--.-- --:--';
  const p2 = (n) => String(n).padStart(2, '0');
  return `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

/**
 * Filter persisted activity entries to drop `tui` `notice` records already visible in `sessionNotices`,
 * preventing duplicates when notices persisted during the current session are loaded from `activity.jsonl`.
 *
 * @param {Array<Record<string, any>>} sessionNotices
 * @param {Array<Record<string, any>>} persistedEntries
 * @returns {Array<Record<string, any>>}
 */
export function deduplicatePersistedActivity(sessionNotices, persistedEntries) {
  const persisted = Array.isArray(persistedEntries) ? persistedEntries.filter((e) => e && typeof e === 'object') : [];
  if (persisted.length === 0) return [];
  const sessions = Array.isArray(sessionNotices) ? sessionNotices.filter((e) => e && typeof e === 'object') : [];
  if (sessions.length === 0) return persisted;

  const sessionMeta = sessions.map((s) => {
    const rawText = String(s.text ?? '').trim();
    const redacted = redactActivityText(rawText);
    return {
      outcome: noticeLevelToOutcome(s.level),
      rawText,
      redacted,
      tsMs: toTimestampMs(s.ts),
      persistedTimestamp: typeof s.persistedTimestamp === 'string' ? s.persistedTimestamp : null,
      persistedSummary: typeof s.persistedSummary === 'string' ? s.persistedSummary : null,
      matched: false,
    };
  });

  const out = [];
  for (const entry of persisted) {
    if (entry.source === 'tui' && entry.action === 'notice') {
      const entryOutcome = typeof entry.outcome === 'string' ? entry.outcome.trim().toLowerCase() : 'info';
      const entrySummary = typeof entry.summary === 'string' ? entry.summary.trim() : '';
      const entryTs = typeof entry.timestamp === 'string' ? entry.timestamp.trim() : '';
      const entryMs = toTimestampMs(entryTs);
      const match = sessionMeta.find((s) => {
        if (s.matched) return false;
        if (s.outcome !== entryOutcome) return false;
        if (s.persistedTimestamp && entryTs && s.persistedTimestamp === entryTs) {
          return !s.persistedSummary || s.persistedSummary === entrySummary;
        }
        const textMatches =
          Boolean(entrySummary) &&
          (entrySummary === s.redacted || entrySummary === s.rawText || (s.persistedSummary && entrySummary === s.persistedSummary));
        if (!textMatches) return false;
        return Number.isFinite(s.tsMs) && Number.isFinite(entryMs) && Math.abs(s.tsMs - entryMs) <= DEDUPE_TIME_TOLERANCE_MS;
      });
      if (match) {
        match.matched = true;
        continue;
      }
    }
    out.push(entry);
  }
  return out;
}

/**
 * Build the canonical ordered list of selectable rows in Activity & Notices (`N`):
 * current-session notices first, followed by deduplicated persisted `hm log` entries.
 *
 * @param {Record<string, any> | null} nm
 * @param {Array<Record<string, any>> | null} history
 * @returns {Array<{ kind: 'session' | 'persisted', index: number, entry: Record<string, any>, level: string, timestamp: string }>}
 */
export function buildNoticesSelectableItems(nm, history) {
  const sessionItems = Array.isArray(history) ? history.filter((e) => e && typeof e === 'object') : [];
  const persistedItems = deduplicatePersistedActivity(sessionItems, nm?.persisted);
  const list = [];
  for (const entry of sessionItems) {
    list.push({
      kind: 'session',
      index: list.length,
      entry,
      level: entry.level || 'info',
      timestamp: toIsoTimestamp(entry.ts),
    });
  }
  for (const entry of persistedItems) {
    list.push({
      kind: 'persisted',
      index: list.length,
      entry,
      level: outcomeToNoticeLevel(entry.outcome),
      timestamp: typeof entry.timestamp === 'string' ? entry.timestamp : '',
    });
  }
  return list;
}

/**
 * Format one selectable notice or persisted activity entry for clipboard copy, scrubbing secrets independently.
 *
 * @param {{ kind: 'session' | 'persisted', entry: Record<string, any> }} item
 * @param {(text: string) => string} scrub
 * @returns {string}
 */
export function formatNoticeItemForClipboard(item, scrub) {
  const cleanLine = (val) => scrub(String(val ?? '')).replace(/\r?\n/g, ' ').trim();
  if (item.kind === 'persisted') {
    const e = item.entry || {};
    const ts = cleanLine(e.timestamp || '--') || '--';
    const source = cleanLine(e.source || 'cli') || 'cli';
    const action = cleanLine(e.action || 'action') || 'action';
    const outcome = cleanLine(e.outcome || 'ok') || 'ok';
    const targets = Array.isArray(e.targets) && e.targets.length > 0 ? cleanLine(e.targets.join(', ')) : '';
    const summary = cleanLine(e.summary || '');
    const error = e.error ? cleanLine(e.error) : '';
    const head = `[${ts}] [${source}/${action}/${outcome}]`;
    const body = `${targets ? `${targets}: ` : ''}${summary}${error && error !== summary ? ` (${error})` : ''}`.trim();
    return body ? `${head} ${body}` : head;
  }
  const e = item.entry || {};
  const tsStr = formatNoticeTimestamp(e.ts);
  const lvl = cleanLine(e.level || 'info') || 'info';
  const txt = cleanLine(e.text ?? '');
  return `[${tsStr}] [${lvl}] ${txt}`;
}

/**
 * Build options for `openBugReportModal(...)` targeting a specific selected entry in Activity & Notices (`N`).
 *
 * @param {{ kind: 'session' | 'persisted', entry: Record<string, any>, level: string, timestamp: string } | null} selectedItem
 * @param {Array<Record<string, any>> | null} noticeHistory
 * @returns {Record<string, any>}
 */
export function buildBugReportOptsForNoticeItem(selectedItem, noticeHistory) {
  const recent = Array.isArray(noticeHistory) ? noticeHistory.slice(0, 15) : [];
  if (!selectedItem || !selectedItem.entry) {
    return {
      contextKind: 'notice',
      noticeHistory: recent,
      includeDiagnostics: true,
    };
  }
  if (selectedItem.kind === 'persisted') {
    const e = selectedItem.entry;
    return {
      contextKind: 'notice',
      selectedEntry: {
        kind: 'persisted',
        timestamp: typeof e.timestamp === 'string' ? e.timestamp : '',
        source: e.source || 'cli',
        action: e.action || 'notice',
        outcome: e.outcome || 'ok',
        level: outcomeToNoticeLevel(e.outcome),
        targets: Array.isArray(e.targets) ? e.targets : [],
        durationMs: Number(e.durationMs) || 0,
        summary: e.summary || '',
        ...(e.error ? { error: e.error } : {}),
        ...(e.command ? { command: e.command } : {}),
      },
      noticeHistory: recent,
      includeDiagnostics: true,
    };
  }
  const e = selectedItem.entry;
  return {
    contextKind: 'notice',
    selectedEntry: {
      kind: 'session',
      timestamp: selectedItem.timestamp || formatNoticeTimestamp(e.ts),
      source: 'tui',
      action: 'notice',
      level: e.level || 'info',
      outcome: noticeLevelToOutcome(e.level),
      text: e.text || '',
    },
    noticeHistory: recent,
    includeDiagnostics: true,
  };
}

function appendSessionNoticeRows(items, { rows, itemRowRanges, selectedIndex, innerW, isAscii }) {
  const prefixW = 20; // pointer (1) + ' ' (1) + HH:MM:SS (8) + '  ' (2) + badge (7) + ' ' (1)
  const msgW = Math.max(10, innerW - prefixW - 1);
  const sessionIndent = ' '.repeat(Math.min(prefixW, Math.max(4, innerW - 10)));

  for (let idx = 0; idx < items.length; idx++) {
    const entry = items[idx];
    const isSel = idx === selectedIndex;
    const tsStr = formatNoticeTimestamp(entry.ts);
    const level = entry.level || 'info';
    const badge =
      level === 'error'
        ? theme.err(c.bold(`${icons.error} err`))
        : level === 'warn'
          ? theme.warn(c.bold(`${icons.warn} warn`))
          : level === 'ok'
            ? theme.ok(`${icons.check} ok`)
            : theme.info(`${isAscii ? '*' : '·'} info`);
    const msgStyle = level === 'error' ? theme.err : level === 'warn' ? theme.warn : theme.text;
    const safeText = sanitizeText(entry.text || '').replace(/\r?\n/g, ' ').trim() || '(empty notice)';
    const wrapped = wrapText(safeText, msgW);
    const marker = isSel ? theme.accent(c.bold(icons.pointer)) : ' ';
    const rowStart = rows.length;

    for (let i = 0; i < wrapped.length; i++) {
      const rawLine =
        i === 0
          ? `${marker} ${theme.muted(tsStr)}  ${padRight(badge, 7)} ${msgStyle(wrapped[i])}`
          : `${sessionIndent}${level === 'error' || level === 'warn' ? msgStyle(wrapped[i]) : theme.subtle(wrapped[i])}`;
      const clipped = truncateVisible(rawLine, innerW);
      rows.push(isSel ? paintSelectedRow(clipped, innerW) : clipped);
    }
    itemRowRanges.push({ idx, rowStart, rowEnd: rows.length - 1 });
  }
}

function appendPersistedActivityRows(persisted, { rows, itemRowRanges, startIdx, selectedIndex, innerW, isAscii }) {
  if (persisted.length === 0) return;
  const sep = isAscii ? ' | ' : ' · ';
  const savedPrefixW = 23; // pointer (1) + ' ' (1) + MM-DD HH:MM (11) + '  ' (2) + badge (7) + ' ' (1)
  const savedMsgW = Math.max(10, innerW - savedPrefixW - 1);
  const savedIndent = ' '.repeat(Math.min(savedPrefixW, Math.max(4, innerW - 10)));
  if (rows.length > 0) rows.push('');
  rows.push(
    truncateVisible(
      ` ${c.bold(theme.accent2('Saved history'))} ${theme.muted(`(hm log${sep}${persisted.length} newest)`)}`,
      innerW
    )
  );
  for (let pIdx = 0; pIdx < persisted.length; pIdx++) {
    const entry = persisted[pIdx];
    const idx = startIdx + pIdx;
    const isSel = idx === selectedIndex;
    const outcome = entry.outcome || 'ok';
    const badge =
      outcome === 'failed'
        ? theme.err(c.bold(`${icons.error} ${entry.action === 'notice' ? 'err' : 'fail'}`))
        : outcome === 'warn'
          ? theme.warn(c.bold(`${icons.warn} warn`))
          : outcome === 'cancelled'
            ? theme.warn(c.bold(`${icons.warn} stop`))
            : outcome === 'dry-run'
              ? theme.info(`${isAscii ? '*' : '·'} dry`)
              : outcome === 'info'
                ? theme.info(`${isAscii ? '*' : '·'} info`)
                : theme.ok(`${icons.check} ok`);
    const msgStyle =
      outcome === 'failed' ? theme.err : outcome === 'cancelled' || outcome === 'warn' ? theme.warn : theme.text;
    const targets = Array.isArray(entry.targets) && entry.targets.length > 0 ? ` ${entry.targets.join(', ')}` : '';
    const rawMsg = `${entry.source || 'cli'}${sep}${entry.action || 'action'}${targets}${sep}${entry.summary || ''}${entry.error ? `${sep}${entry.error}` : ''}`;
    const safeMsg = sanitizeText(rawMsg).replace(/\r?\n/g, ' ').trim();
    const wrapped = wrapText(safeMsg, savedMsgW);
    const marker = isSel ? theme.accent(c.bold(icons.pointer)) : ' ';
    const rowStart = rows.length;

    for (let i = 0; i < wrapped.length; i++) {
      const rawLine =
        i === 0
          ? `${marker} ${theme.muted(formatSavedActivityTimestamp(entry.timestamp))}  ${padRight(badge, 7)} ${msgStyle(wrapped[i])}`
          : `${savedIndent}${outcome === 'failed' || outcome === 'warn' || outcome === 'cancelled' ? msgStyle(wrapped[i]) : theme.subtle(wrapped[i])}`;
      const clipped = truncateVisible(rawLine, innerW);
      rows.push(isSel ? paintSelectedRow(clipped, innerW) : clipped);
    }
    itemRowRanges.push({ idx, rowStart, rowEnd: rows.length - 1 });
  }
}

function buildNoticesFooter(innerW, isAscii) {
  const g = getUiGlyphs(isAscii);
  const candidates = [
    ` ${theme.keyCap(g.arrowsUD)} ${theme.subtle('select')}  ` +
      `${theme.keyCap('!')}/${theme.keyCap('B')} ${theme.accent2('bug')}  ` +
      `${theme.keyCap('c')} ${theme.subtle('copy')}  ` +
      `${theme.keyCap('C')} ${theme.subtle('all')}  ` +
      `${theme.keyCap('X')} ${theme.subtle('clear log')}  ` +
      `${theme.keyCap('Esc')}/${theme.keyCap('N')} ${theme.text('close')}`,
    ` ${theme.keyCap(g.arrowsUD)} ${theme.subtle('select')}  ` +
      `${theme.keyCap('!')} ${theme.accent2('bug')}  ` +
      `${theme.keyCap('c')} ${theme.subtle('copy')}  ` +
      `${theme.keyCap('C')} ${theme.subtle('all')}  ` +
      `${theme.keyCap('X')} ${theme.subtle('clear log')}  ` +
      `${theme.keyCap('Esc')} ${theme.text('close')}`,
    ` ${theme.keyCap('!')} ${theme.accent2('bug')}  ` +
      `${theme.keyCap('c')} ${theme.subtle('copy')}  ` +
      `${theme.keyCap('C')} ${theme.subtle('all')}  ` +
      `${theme.keyCap('X')} ${theme.subtle('clear log')}  ` +
      `${theme.keyCap('Esc')} ${theme.text('close')}`,
    ` ${theme.keyCap('!')} ${theme.accent2('bug')}  ` +
      `${theme.keyCap('c')} ${theme.subtle('copy')}  ` +
      `${theme.keyCap('X')} ${theme.subtle('clear log')}  ` +
      `${theme.keyCap('Esc')} ${theme.text('close')}`,
    ` ${theme.keyCap('c')} ${theme.subtle('copy')}  ` +
      `${theme.keyCap('X')} ${theme.subtle('clear log')}  ` +
      `${theme.keyCap('Esc')} ${theme.text('close')}`,
  ];
  const picked = candidates.find((cand) => visibleLength(cand) <= innerW) || candidates[candidates.length - 1];
  return truncateVisible(picked, innerW);
}

/**
 * Render a centered scrollable, selectable Activity & Notices popup showing recent session toasts
 * (newest first), followed by deduplicated persisted activity history (`nm.persisted`, from `hm log`).
 *
 * @param {Record<string, any> | null} nm
 * @param {Array<Record<string, any>> | null} history
 * @param {number} totalW
 * @param {number} totalH
 * @param {Record<string, any> | null} [meta]
 * @returns {string[]}
 */
export function buildNoticesModal(nm, history, totalW, totalH, meta = null) {
  const safeW = Math.max(24, Math.floor(Number(totalW) || 80));
  const safeH = Math.max(6, Math.floor(Number(totalH) || 24));
  const maxW = Math.min(safeW, Math.max(Math.min(44, safeW), Math.min(safeW - 6, 86)));
  const maxH = Math.min(safeH, Math.max(Math.min(8, safeH), Math.min(safeH - 2, 24)));
  const innerW = Math.max(16, maxW - 2);
  const isAscii = getIconMode() === 'ascii';

  const items = Array.isArray(history) ? history.filter((e) => e && typeof e === 'object') : [];
  const persisted = deduplicatePersistedActivity(items, nm?.persisted);
  const totalSelectable = items.length + persisted.length;
  const rawSel = Number(nm?.selectedIndex);
  const selectedIndex =
    totalSelectable > 0
      ? Math.max(0, Math.min(totalSelectable - 1, Number.isFinite(rawSel) ? Math.floor(rawSel) : 0))
      : 0;
  if (nm && typeof nm === 'object' && typeof nm.selectedIndex === 'number') {
    nm.selectedIndex = selectedIndex;
  }

  /** @type {string[]} */
  const rows = [];
  /** @type {Array<{ idx: number, rowStart: number, rowEnd: number }>} */
  const itemRowRanges = [];
  appendSessionNoticeRows(items, { rows, itemRowRanges, selectedIndex, innerW, isAscii });
  appendPersistedActivityRows(persisted, { rows, itemRowRanges, startIdx: items.length, selectedIndex, innerW, isAscii });

  const desiredH = rows.length === 0 ? Math.min(maxH, 9) : Math.min(maxH, Math.max(9, rows.length + 4));
  const boxH = Math.min(safeH, Math.max(6, desiredH));
  const innerH = Math.max(4, boxH - 2);
  const listH = Math.max(1, innerH - 2);

  const maxOff = Math.max(0, rows.length - listH);
  let off = Math.max(0, Math.min(Math.floor(Number(nm?.scrollOffset) || 0), maxOff));
  if (nm?.ensureSelectedVisible && itemRowRanges[selectedIndex]) {
    const { rowStart, rowEnd } = itemRowRanges[selectedIndex];
    if (rowStart < off) {
      off = rowStart;
    } else if (rowEnd >= off + listH) {
      off = Math.min(rowStart, rowEnd - listH + 1);
    }
    off = Math.max(0, Math.min(off, maxOff));
    nm.scrollOffset = off;
    nm.ensureSelectedVisible = false;
  }

  if (meta && typeof meta === 'object') {
    meta.maxScroll = maxOff;
    meta.listH = listH;
    meta.totalItems = itemRowRanges.length;
    meta.selectedIndex = selectedIndex;
    meta.scrollOffset = off;
    meta.visibleItems = [];
    for (const r of itemRowRanges) {
      const visStart = Math.max(r.rowStart, off);
      const visEnd = Math.min(r.rowEnd, off + listH - 1);
      if (visStart <= visEnd) {
        meta.visibleItems.push({ idx: r.idx, relRowStart: visStart - off, relRowEnd: visEnd - off });
      }
    }
  }

  const content = [];
  if (rows.length === 0) {
    const emptyMsg = 'No activity notices recorded in this session yet.';
    const emptyPadLeft = Math.max(1, Math.floor((innerW - visibleLength(emptyMsg)) / 2));
    const emptyPadTop = Math.max(0, Math.floor((listH - 1) / 2));
    for (let i = 0; i < emptyPadTop; i++) content.push('');
    content.push(truncateVisible(' '.repeat(emptyPadLeft) + theme.muted(emptyMsg), innerW));
    while (content.length < listH) content.push('');
  } else {
    for (const r of rows.slice(off, off + listH)) content.push(r);
    while (content.length < listH) content.push('');
  }

  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
  content.push(buildNoticesFooter(innerW, isAscii));

  const sepDot = isAscii ? ' | ' : ' · ';
  const countLabel =
    `${items.length} ${items.length === 1 ? 'notice' : 'notices'}` +
    (persisted.length > 0 ? `${sepDot}${persisted.length} saved` : '');
  const rightTitle =
    totalSelectable > 0 && (maxOff > 0 || totalSelectable > 1)
      ? theme.muted(`${countLabel}${sepDot}${selectedIndex + 1}/${totalSelectable}`)
      : theme.muted(countLabel);

  return renderBox({
    title: c.bold(theme.accent('Activity & Notices')),
    rightTitle,
    width: maxW,
    height: boxH,
    content,
    focused: true,
    scrollbar: { offset: off, visible: listH, total: rows.length },
  });
}

/**
 * Populate hitMap bounds and clickable row regions for the Activity & Notices modal.
 *
 * @param {Record<string, any>} hitMap
 * @param {{ leftPad: number, topPad: number, modalW: number, modalH: number }} placement
 * @param {Record<string, any>} noticesMeta
 */
export function applyNoticesHitMap(hitMap, placement, noticesMeta) {
  hitMap.noticesMaxScroll = Math.max(0, Math.floor(Number(noticesMeta?.maxScroll) || 0));
  hitMap.noticesBounds = {
    startCol: placement.leftPad + 1,
    endCol: placement.leftPad + placement.modalW,
    startRow: 3 + placement.topPad,
    endRow: 3 + placement.topPad + placement.modalH - 1,
  };
  const firstListRow = 3 + placement.topPad + 1;
  const visible = Array.isArray(noticesMeta?.visibleItems) ? noticesMeta.visibleItems : [];
  hitMap.noticesItems = visible.map((it) => ({
    idx: it.idx,
    rowStart: firstListRow + it.relRowStart,
    rowEnd: firstListRow + it.relRowEnd,
    startCol: placement.leftPad + 2,
    endCol: placement.leftPad + placement.modalW - 1,
  }));
}

/**
 * Handle mouse events while the Activity & Notices modal is open:
 * wheel scrolls the list, left-click on an entry selects it, left-click outside closes the modal.
 *
 * @param {Record<string, any>} state
 * @param {Record<string, any>} runtime
 * @param {{ row: number, col: number, isLeftClick: boolean, isWheelUp: boolean, isWheelDown: boolean }} evt
 * @param {() => void} render
 */
export function handleNoticesModalMouse(state, runtime, { row, col, isLeftClick, isWheelUp, isWheelDown }, render) {
  const nm = state.noticesModal;
  if (!nm) return;
  const maxScroll = Math.max(0, Math.floor(Number(runtime.lastHitMap.noticesMaxScroll) || 0));
  if (isWheelUp) {
    nm.scrollOffset = Math.max(0, (nm.scrollOffset || 0) - 2);
    nm.ensureSelectedVisible = false;
    render();
    return;
  }
  if (isWheelDown) {
    nm.scrollOffset = Math.min(maxScroll, (nm.scrollOffset || 0) + 2);
    nm.ensureSelectedVisible = false;
    render();
    return;
  }
  if (isLeftClick) {
    const hit = (runtime.lastHitMap.noticesItems || []).find(
      (it) => row >= it.rowStart && row <= it.rowEnd && col >= it.startCol && col <= it.endCol
    );
    if (hit) {
      nm.selectedIndex = hit.idx;
      nm.ensureSelectedVisible = true;
      render();
      return;
    }
    const nb = runtime.lastHitMap.noticesBounds;
    const inside = nb && col >= nb.startCol && col <= nb.endCol && row >= nb.startRow && row <= nb.endRow;
    if (!inside) {
      state.noticesModal = null;
      render();
    }
  }
}
