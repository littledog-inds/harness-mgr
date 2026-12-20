// Pure TUI state and responsive renderer for the Cross-Machine Compare modal (#669).
// Displays Local-only / Remote-only / Drifted / In-sync items and redacted unified diffs.

import {
  BOX,
  c,
  getUiGlyphs,
  padRight,
  paintSelectedRow,
  renderBox,
  sanitizeText,
  theme,
  truncateVisible,
} from '../ansi.js';
import { buildModalFooter, computeScrollWindow } from './primitives.js';
import { renderCenteredOverlay } from './modals.js';

export const COMPARE_STATUS_FILTERS = Object.freeze([
  { id: 'all', label: 'All' },
  { id: 'drifted', label: 'Drifted' },
  { id: 'remote-only', label: 'Remote-only' },
  { id: 'local-only', label: 'Local-only' },
  { id: 'in-sync', label: 'In sync' },
]);

export const COMPARE_CATEGORY_FILTERS = Object.freeze([
  { id: 'all', label: 'All' },
  { id: 'tools', label: 'Tools' },
  { id: 'mcps', label: 'MCPs' },
  { id: 'skills', label: 'Skills' },
  { id: 'statuslines', label: 'Statuslines' },
  { id: 'rules', label: 'Rules' },
  { id: 'configs', label: 'Configs' },
  { id: 'shell', label: 'Shell' },
]);

/**
 * Create state for the Cross-Machine Compare modal.
 *
 * @param {Record<string, any>} [opts]
 */
export function createCompareModalState(opts = {}) {
  const hasReport = Boolean(opts.report);
  const targets = Array.isArray(opts.targets) ? opts.targets : [];
  return {
    view: opts.view || (hasReport ? 'list' : 'picker'), // 'picker' | 'list' | 'diff'
    loading: Boolean(opts.loading),
    error: opts.error ? String(opts.error) : null,
    statusMessage: opts.statusMessage ? String(opts.statusMessage) : null,
    statusTone: opts.statusTone || 'ok',
    targetLabel: opts.targetLabel ? String(opts.targetLabel) : null,
    activeTarget: opts.activeTarget || null,
    isWsl: Boolean(opts.isWsl),
    wslDistro: opts.wslDistro || null,
    targets,
    selectedTarget: 0,
    targetScroll: 0,
    report: opts.report || null,
    statusFilter: opts.statusFilter || 'all',
    categoryFilter: opts.categoryFilter || 'all',
    selectedIdx: 0,
    scrollOffset: 0,
    diffScroll: 0,
    checkedIds: new Set(Array.isArray(opts.checkedIds) ? opts.checkedIds : []),
  };
}

const CATEGORY_GROUP_MAP = Object.freeze({
  tools: new Set(['harnesses', 'utilities', 'lsps', 'apps']),
  mcps: new Set(['mcps']),
  skills: new Set(['skills']),
  statuslines: new Set(['statuslines']),
  rules: new Set(['rules']),
  configs: new Set(['configs']),
  shell: new Set(['shellProfiles']),
});

/**
 * Return filtered comparison items for the modal's active status and category filters.
 *
 * @param {any} cm
 */
export function getVisibleCompareItems(cm) {
  const list = Array.isArray(cm?.report?.items) ? cm.report.items : [];
  const status = cm?.statusFilter || 'all';
  const cat = cm?.categoryFilter || 'all';
  const allowedCats = cat !== 'all' ? CATEGORY_GROUP_MAP[cat] || new Set([cat]) : null;
  return list.filter((it) => {
    if (status !== 'all' && it.status !== status) return false;
    if (allowedCats && !allowedCats.has(it.category)) return false;
    return true;
  });
}

function statusBadge(status) {
  switch (status) {
    case 'drifted':
      return { glyph: '~', label: 'DRIFT', color: c.yellow };
    case 'remote-only':
      return { glyph: '+', label: 'REMOTE', color: c.cyan };
    case 'local-only':
      return { glyph: '-', label: 'LOCAL', color: c.magenta };
    default:
      return { glyph: '=', label: 'SYNC', color: c.green };
  }
}

function renderFilterBar(cm, innerW) {
  const s = cm.report?.summary || { total: 0, drifted: 0, remoteOnly: 0, localOnly: 0, inSync: 0 };
  const counts = {
    all: s.total,
    drifted: s.drifted,
    'remote-only': s.remoteOnly,
    'local-only': s.localOnly,
    'in-sync': s.inSync,
  };
  const compact = innerW < 74;
  const shortLabels = { all: 'All', drifted: 'Drift', 'remote-only': 'Rem', 'local-only': 'Loc', 'in-sync': 'Sync' };
  const chips = COMPARE_STATUS_FILTERS.map((f) => {
    const base = compact ? shortLabels[f.id] || f.label : f.label;
    const label = `${base}(${counts[f.id] ?? 0})`;
    return cm.statusFilter === f.id ? c.bold(theme.accent(`[${label}]`)) : c.gray(` ${label}`);
  }).join('');
  const catDef = COMPARE_CATEGORY_FILTERS.find((x) => x.id === cm.categoryFilter) || COMPARE_CATEGORY_FILTERS[0];
  const right = compact ? c.gray(` ${catDef.label}`) : c.gray(`  Cat:${c.cyan(catDef.label)}`);
  return padRight(truncateVisible(`${chips}${right}`, innerW), innerW);
}

function renderItemRow(item, selected, checked, width) {
  const b = statusBadge(item.status);
  const checkMark = checked ? '[x]' : '[ ]';
  const diffTag = item.hasDiff ? ' [diff]' : '';
  const summary =
    item.status === 'drifted'
      ? `${item.localSummary || '-'} -> ${item.remoteSummary || '-'}`
      : item.status === 'remote-only'
        ? item.remoteSummary || 'remote'
        : item.localSummary || 'local';
  const line = `${checkMark} ${b.glyph} [${item.categoryLabel}] ${sanitizeText(item.name)}${diffTag}${width >= 60 ? `  ${sanitizeText(summary)}` : ''}`;
  const clamped = padRight(truncateVisible(line, width), width);
  if (selected) return paintSelectedRow(clamped, width);
  const coloredPrefix = `${checked ? c.green(checkMark) : c.gray(checkMark)} ${b.color(b.glyph)} ${c.gray(`[${item.categoryLabel}]`)} `;
  const rest = `${c.bold(sanitizeText(item.name))}${diffTag ? c.cyan(diffTag) : ''}${width >= 60 ? `  ${c.gray(sanitizeText(summary))}` : ''}`;
  return padRight(truncateVisible(`${coloredPrefix}${rest}`, width), width);
}

function buildDetailLinesForItem(item, width) {
  if (!item) return [c.gray('Select an item to inspect details or redacted diffs.')];
  const lines = [];
  const b = statusBadge(item.status);
  lines.push(truncateVisible(`${b.color(c.bold(`[${b.label}]`))} ${c.bold(sanitizeText(item.name))} ${c.gray(`(${item.categoryLabel})`)}`, width));
  if (item.displayPath) lines.push(truncateVisible(`${c.gray('Path:')}   ${sanitizeText(item.displayPath)}`, width));
  if (item.driftReason) lines.push(truncateVisible(`${c.gray('Drift:')}  ${c.yellow(sanitizeText(item.driftReason))}`, width));
  lines.push(truncateVisible(`${c.gray('Local:')}  ${sanitizeText(item.localSummary || '(absent)')}`, width));
  lines.push(truncateVisible(`${c.gray('Remote:')} ${sanitizeText(item.remoteSummary || '(absent)')}`, width));

  if (item.hasDiff && Array.isArray(item.diff?.unifiedLines) && item.diff.unifiedLines.length > 0) {
    lines.push(c.gray(BOX.h.repeat(Math.max(4, Math.min(width, 48)))));
    lines.push(c.bold(c.cyan(`Redacted Unified Diff (+${item.diff.added || 0} / -${item.diff.removed || 0})`)));
    for (const raw of item.diff.unifiedLines) {
      const safe = sanitizeText(raw);
      const clipped = truncateVisible(safe, width);
      if (safe.startsWith('+') && !safe.startsWith('+++')) lines.push(c.green(clipped));
      else if (safe.startsWith('-') && !safe.startsWith('---')) lines.push(c.red(clipped));
      else if (safe.startsWith('@@')) lines.push(c.cyan(clipped));
      else lines.push(c.gray(clipped));
    }
    if (item.diff.truncated) lines.push(c.yellow('... diff truncated ...'));
  } else {
    lines.push('');
    lines.push(c.gray('No line diff available for this item (metadata comparison shown above).'));
  }
  return lines;
}

function renderPickerBody(cm, innerW, bodyRows) {
  const rows = [];
  rows.push(padRight(truncateVisible(c.gray('Choose a remote hm session or WSL distro to compare against this machine:'), innerW), innerW));
  rows.push('');
  if (cm.loading) {
    rows.push(padRight(c.cyan('Collecting redacted local & remote inventory...'), innerW));
  } else if (cm.error) {
    rows.push(padRight(truncateVisible(c.red(sanitizeText(cm.error)), innerW), innerW));
  } else if (!cm.targets || cm.targets.length === 0) {
    rows.push(padRight(truncateVisible(c.yellow('No active local hm remote sessions or WSL targets found.'), innerW), innerW));
    rows.push(padRight(truncateVisible(c.gray('Start one with `hm remote spawn` or run `hm remote compare --url <url> --tui`.'), innerW), innerW));
  } else {
    const sel = Math.max(0, Math.min(cm.selectedTarget || 0, cm.targets.length - 1));
    const win = computeScrollWindow(sel, cm.targets.length, Math.max(1, bodyRows - 2), cm.targetScroll || 0);
    cm.targetScroll = win.scrollStart;
    for (let i = win.scrollStart; i < win.scrollStart + win.visibleCount; i += 1) {
      const t = cm.targets[i];
      const text = `${t.kind === 'wsl' ? '[WSL]' : '[REMOTE]'} ${sanitizeText(t.label)}  ${sanitizeText(t.detail || '')}`;
      const clamped = padRight(truncateVisible(text, innerW), innerW);
      rows.push(i === sel ? paintSelectedRow(clamped, innerW) : clamped);
    }
  }
  while (rows.length < bodyRows) rows.push(' '.repeat(innerW));
  return rows.slice(0, bodyRows);
}

/**
 * Render the Cross-Machine Compare modal box lines and hit-test metadata.
 *
 * @param {any} cm
 * @param {number} totalW
 * @param {number} totalH
 * @param {Record<string, any>} [meta]
 */
export function renderCompareModal(cm, totalW, totalH, meta = {}) {
  const modalW = Math.min(totalW, Math.max(Math.min(54, totalW), Math.min(totalW - 4, 124)));
  const modalH = Math.min(totalH, Math.max(Math.min(12, totalH), Math.min(totalH - 2, 42)));
  const innerW = Math.max(20, modalW - 4);
  const bodyRows = Math.max(4, modalH - 3);
  const g = getUiGlyphs();

  const localLabel = cm?.report?.local?.label || 'Local';
  const remoteLabel = cm?.report?.remote?.target || cm?.targetLabel || cm?.report?.remote?.label || 'Remote';
  const rawTitle = cm?.view === 'picker'
    ? 'Cross-Machine Compare — Select Target'
    : innerW < 58
      ? `Compare: ${sanitizeText(localLabel)} vs Remote`
      : `Compare: ${sanitizeText(localLabel)} <-> ${sanitizeText(remoteLabel)}`;
  const title = truncateVisible(rawTitle, Math.max(12, modalW - 6));

  let contentLines = [];
  let footerCandidates = [];
  meta.view = cm?.view || 'list';
  meta.maxScroll = 0;

  if (cm?.view === 'picker') {
    contentLines = renderPickerBody(cm, innerW, bodyRows);
    footerCandidates = ['[Enter] Compare  [r] Refresh targets  [Esc/q] Close'];
  } else if (cm?.loading) {
    contentLines = [padRight(c.cyan('Fetching redacted remote inventory and computing diffs...'), innerW)];
    while (contentLines.length < bodyRows) contentLines.push(' '.repeat(innerW));
    footerCandidates = ['[Esc/q] Close'];
  } else if (cm?.error) {
    contentLines = [padRight(truncateVisible(c.red(sanitizeText(cm.error)), innerW), innerW)];
    while (contentLines.length < bodyRows) contentLines.push(' '.repeat(innerW));
    footerCandidates = [cm.targets?.length ? '[r] Retry  [Backspace] Targets  [Esc/q] Close' : '[r] Retry  [Esc/q] Close'];
  } else {
    const visible = getVisibleCompareItems(cm);
    const selIdx = visible.length > 0 ? Math.max(0, Math.min(cm.selectedIdx || 0, visible.length - 1)) : -1;
    const selectedItem = selIdx >= 0 ? visible[selIdx] : null;

    if (cm.view === 'diff') {
      const detailLines = buildDetailLinesForItem(selectedItem, innerW);
      const maxScroll = Math.max(0, detailLines.length - bodyRows);
      meta.maxScroll = maxScroll;
      const scroll = Math.max(0, Math.min(cm.diffScroll || 0, maxScroll));
      const slice = detailLines.slice(scroll, scroll + bodyRows).map((l) => padRight(truncateVisible(l, innerW), innerW));
      while (slice.length < bodyRows) slice.push(' '.repeat(innerW));
      contentLines = slice;
      footerCandidates = [`[${g.arrowsUD}/PgUp/PgDn] Scroll diff  [e] Export Gold Setup  [a] Apply  [Esc] Back`];
    } else {
      const filterLine = renderFilterBar(cm, innerW);
      const listH = Math.max(2, bodyRows - 2);
      const splitWide = innerW >= 92;
      const leftW = splitWide ? Math.floor(innerW * 0.52) : innerW;
      const rightW = splitWide ? innerW - leftW - 3 : 0;

      const listLines = [];
      if (visible.length === 0) {
        listLines.push(padRight(c.gray('No items match the current filter.'), leftW));
      } else {
        const win = computeScrollWindow(selIdx, visible.length, listH, cm.scrollOffset || 0);
        cm.scrollOffset = win.scrollStart;
        meta.visibleStart = win.scrollStart;
        meta.visibleCount = win.visibleCount;
        for (let i = win.scrollStart; i < win.scrollStart + win.visibleCount; i += 1) {
          const item = visible[i];
          listLines.push(renderItemRow(item, i === selIdx, Boolean(cm.checkedIds?.has(item.id)), leftW));
        }
      }
      while (listLines.length < listH) listLines.push(' '.repeat(leftW));

      const bodyLines = [];
      if (splitWide) {
        const preview = buildDetailLinesForItem(selectedItem, rightW);
        for (let r = 0; r < listH; r += 1) {
          const rightLine = padRight(truncateVisible(preview[r] || '', rightW), rightW);
          bodyLines.push(`${listLines[r]} ${c.gray(BOX.v)} ${rightLine}`);
        }
      } else {
        bodyLines.push(...listLines);
      }

      const statusColor = cm.statusTone === 'err' ? c.red : cm.statusTone === 'warn' ? c.yellow : c.green;
      const statusText = cm.statusMessage
        ? statusColor(sanitizeText(cm.statusMessage))
        : innerW < 64
          ? c.gray(`Selected: ${cm.checkedIds?.size || 0} · Redacted`)
          : c.gray(`Selected for Gold Setup: ${cm.checkedIds?.size || 0} item(s) · Strict redaction active`);
      const statusLine = padRight(truncateVisible(statusText, innerW), innerW);

      contentLines = [filterLine, ...bodyLines, statusLine];
      footerCandidates = [
        '[Enter/d] Diff  [Tab/c] Filter  [Space] Select  [e] Export  [a] Apply  [Esc] Close',
        '[d] Diff  [Tab] Filter  [e] Export  [a] Apply  [Esc] Close',
        '[d] Diff  [f] Filter  [e] Export  [Esc] Close',
      ];
    }
  }

  const footerText = buildModalFooter(footerCandidates, innerW);
  const paddedContent = [...contentLines, padRight(c.gray(footerText), innerW)].map(
    (line) => ` ${padRight(truncateVisible(line, innerW), innerW)} `
  );
  const lines = renderBox({
    title,
    width: modalW,
    height: modalH,
    content: paddedContent,
    focused: true,
  });

  return { lines, modalW, modalH };
}

/**
 * Render the compare modal centered over the TUI background and populate hitMap bounds.
 *
 * @param {any} cm
 * @param {number} W
 * @param {number} bodyH
 * @param {string[]} bgLines
 * @param {any} hitMap
 */
export function renderCompareOverlay(cm, W, bodyH, bgLines, hitMap) {
  const meta = { visibleStart: 0, visibleCount: 0, maxScroll: 0, view: 'list' };
  const built = renderCompareModal(cm, W, bodyH, meta);
  const placement = renderCenteredOverlay(W, bodyH, built.lines, true, bgLines);
  if (hitMap) {
    hitMap.compareMaxScroll = meta.maxScroll || 0;
  }
  return placement.lines;
}

/**
 * Handle wheel scrolling inside the compare modal and return whether a re-render is needed.
 *
 * @param {any} cm
 * @param {{ isWheelUp?: boolean, isWheelDown?: boolean, maxScroll?: number }} opts
 * @returns {boolean}
 */
export function handleCompareModalMouse(cm, { isWheelUp = false, isWheelDown = false, maxScroll = 0 } = {}) {
  if (!cm || (!isWheelUp && !isWheelDown)) return false;
  const step = isWheelUp ? -1 : 1;
  if (cm.view === 'diff') {
    const cap = Math.max(0, Math.floor(Number(maxScroll) || 0));
    const prev = Math.max(0, Math.min(cap, cm.diffScroll || 0));
    const next = Math.max(0, Math.min(cap, prev + step * 3));
    cm.diffScroll = next;
    return next !== prev;
  }
  if (cm.view === 'picker') {
    const len = Array.isArray(cm.targets) ? cm.targets.length : 0;
    if (len === 0) return false;
    const prev = cm.selectedTarget || 0;
    const next = Math.max(0, Math.min(len - 1, prev + step));
    cm.selectedTarget = next;
    return next !== prev;
  }
  const len = getVisibleCompareItems(cm).length;
  if (len === 0) return false;
  const prev = cm.selectedIdx || 0;
  const next = Math.max(0, Math.min(len - 1, prev + step));
  cm.selectedIdx = next;
  return next !== prev;
}
