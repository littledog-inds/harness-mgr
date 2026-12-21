import { activeKey } from '../keybindings.js';
import { doctorColumns } from './layout.js';
// Pure TUI renderers for [3] Doctor master & inspector panes (zero filesystem/network I/O)

import {
  BOX,
  asciiVerbatim,
  c,
  createTableRowFormatter,
  getIconMode,
  getSpinnerFrame,
  getUiGlyphs,
  icons,
  paintSelectedRow,
  renderBox,
  sanitizeText,
  theme,
  truncateVisible,
  visibleLength,
} from '../ansi.js';
import { hoverCells, tableCells } from './hover.js';
import { countDoctorBatchSelected, formatDoctorBatchRowPrefix, formatDoctorBatchSummaryBadge, isDoctorItemBatchSelectable } from './doctor-batch.js';
import {
  DOCTOR_FILTERS,
  DOCTOR_SORTS,
  computeSummaryFromState,
  doctorFixTierBadge,
  filterDoctorItemsByCategory,
  getDoctorDisplayItems,
  getRawDoctorItems,
  normalizeSeverity,
  resolveItemFixTier,
} from './doctor-shared.js';
import { buildDoctorInspectorPanel } from './doctor-inspector.js';

export { DOCTOR_FILTERS, DOCTOR_SORTS, buildDoctorInspectorPanel, filterDoctorItemsByCategory, getDoctorDisplayItems };

// [F] spans all categories. [S] only selects visible findings.
function doctorSummaryRow(state, items, visible, selected, summary, width) {
  const count = items.filter(isDoctorItemBatchSelectable).length;
  const hint = (key, label) => `${theme.keyCap(activeKey(state, 'doctor', key))} ${theme.muted(label)}`;
  const hints = [];
  if (count) {
    hints.push(hint('F', `fix all (${count})`));
    if (selected) hints.push(hint('f', 'fix selected'));
    if (visible.some(isDoctorItemBatchSelectable)) hints.push(hint('S', 'select fixable'));
  }
  const available = width - visibleLength(summary) - 2;
  const other = [hint('B', 'doctors'), hint('E', 'export'), hint('c', 'report')].join(' ');
  if (visibleLength([...hints, other].join(' ')) <= available) hints.push(other);
  while (hints.length > 1 && visibleLength(hints.join(' ')) > available) hints.pop();
  if (!hints.length) return truncateVisible(summary, width);
  const actions = hints.join(' ');
  const leftWidth = width - visibleLength(actions) - 2;
  if (leftWidth < 1) return truncateVisible(actions, width);
  const left = truncateVisible(summary, leftWidth);
  return left + ' '.repeat(leftWidth - visibleLength(left) + 1) + actions + ' ';
}

function doctorKindBadge(item) {
  const sev = normalizeSeverity(item?.severity);
  switch (item?.kind) {
    case 'repair':
      return theme.err(c.bold(`${icons.error} repair`));
    case 'config-syntax':
      if (sev === 'warn') return theme.warn(`${icons.warn} config`);
      if (sev === 'info') return theme.info(`${icons.avail} config`);
      return theme.err(c.bold(`${icons.error} config`));
    case 'config-secret':
      return theme.err(c.bold(`${icons.error} secret`));
    case 'workspace-approval':
      return theme.warn(`${icons.warn} policy`);
    case 'auth-perms':
      return theme.warn(`${icons.warn} perms`);
    case 'mcp-broken':
    case 'mcp-live-error':
      return theme.err(c.bold(`${icons.error} mcp`));
    case 'mcp-windows':
    case 'mcp-live-timeout':
    case 'mcp-context-cost':
      return sev === 'error' ? theme.err(c.bold(`${icons.error} mcp`)) : theme.warn(`${icons.warn} mcp`);
    case 'mcp-live-skipped':
      return theme.muted(`${icons.avail} mcp`);
    case 'gitignore-leak':
      return sev === 'error' ? theme.err(c.bold(`${icons.error} git`)) : theme.warn(`${icons.warn} git`);
    case 'hm-shadowed':
    case 'hm-cloud-git':
      return theme.warn(`${icons.warn} hm`);
    case 'hm-wsl-interop':
      return theme.info(`${icons.avail} hm`);
    case 'live-auth-expired':
      return sev === 'warn' ? theme.warn(`${icons.warn} auth`) : theme.err(c.bold(`${icons.error} auth`));
    case 'live-auth-conflict':
    case 'live-auth-status':
      return sev === 'error' ? theme.err(c.bold(`${icons.error} auth`)) : sev === 'info' ? theme.info(`${icons.avail} auth`) : theme.warn(`${icons.warn} auth`);
    case 'lsp-broken':
      return theme.err(c.bold(`${icons.error} lsp`));
    case 'lsp-off-path':
      return theme.warn(`${icons.pathOff} lsp`);
    case 'lsp-unwired':
      return theme.warn(`${icons.warn} lsp`);
    case 'hook-broken':
      return theme.err(c.bold(`${icons.error} hook`));
    case 'statusline-broken':
      return theme.err(c.bold(`${icons.error} stat`));
    case 'hook-crlf':
    case 'hook-hygiene':
      return sev === 'info' ? theme.info(`${icons.avail} hook`) : theme.warn(`${icons.warn} hook`);
    case 'hook-duplicate':
      return theme.warn(`${icons.dup} hook`);
    case 'instruction-shadowing':
      return theme.warn(`${icons.warn} shadow`);
    case 'instruction-size':
      if (sev === 'error') return theme.err(c.bold(`${icons.error} size`));
      if (sev === 'info') return theme.info(`${icons.avail} size`);
      return theme.warn(`${icons.warn} size`);
    case 'instruction-hygiene':
      if (sev === 'error') return theme.err(c.bold(`${icons.error} rules`));
      if (sev === 'info') return theme.info(`${icons.avail} rules`);
      return theme.warn(`${icons.warn} rules`);
    case 'skill-duplicate':
      return sev === 'info' ? theme.info(`${icons.avail} skill`) : theme.warn(`${icons.dup} skill`);
    case 'skill-override':
      return theme.accent2(`${icons.auto} skill`);
    case 'path':
    case 'not-in-path':
    case 'path-not-persisted':
      return theme.warn(`${icons.pathOff} path`);
    case 'duplicate':
      return theme.warn(`${icons.dup} dup`);
    case 'npm-allow-scripts':
      return theme.warn(`${icons.warn} script`);
    case 'arch':
    case 'arch-mismatch':
      if (sev === 'error') return theme.err(c.bold(`${icons.error} arch`));
      if (sev === 'info') return theme.info(`${icons.avail} arch`);
      return theme.warn(`${icons.warn} arch`);
    case 'desktop-cli':
      return sev === 'warn' ? theme.warn(`${icons.pathOff} cli`) : theme.muted(`${icons.avail} cli`);
    case 'state-bloat':
      if (sev === 'error') return theme.err(c.bold(`${icons.error} state`));
      if (sev === 'info') return theme.info(`${icons.avail} state`);
      return theme.warn(`${icons.warn} state`);
    case 'data-footprint':
      return theme.info(`${icons.avail} data`);
    case 'cache-bloat':
      return sev === 'info' ? theme.info(`${icons.avail} cache`) : theme.warn(`${icons.warn} cache`);
    case 'stale-lock':
      return theme.warn(`${icons.warn} lock`);
    case 'path-hygiene':
      return sev === 'warn' ? theme.warn(`${icons.pathOff} PATH`) : theme.info(`${icons.avail} PATH`);
    case 'path-pending-restart':
      return theme.info(`${icons.avail} PATH`);
    case 'node-bundled':
    case 'node-eol':
    case 'node-outdated':
      return sev === 'warn' ? theme.warn(`${icons.warn} node`) : theme.info(`${icons.avail} node`);
    case 'toolchain':
      return sev === 'warn' ? theme.warn(`${icons.warn} tool`) : theme.muted(`${icons.avail} tool`);
    case 'auth-conflict':
      return theme.warn(`${icons.warn} auth`);
    case 'auth-override':
      return sev === 'warn' ? theme.warn(`${icons.warn} auth`) : theme.info(`${icons.avail} auth`);
    case 'auth':
      return theme.info(`${icons.avail} auth`);
    case 'artifact':
      return sev === 'warn' ? theme.warn(`${icons.old} old`) : theme.accent2(`${icons.old} old`);
    case 'shim':
      return theme.muted(`${icons.shim} shim`);
    default:
      if (sev === 'error') return theme.err(c.bold(`${icons.error} err`));
      if (sev === 'warn') return theme.warn(`${icons.warn} warn`);
      return theme.muted(`${icons.avail} info`);
  }
}

function getSelectedIndex(state, listLen) {
  const rawSel =
    typeof state?.selected === 'number'
      ? state.selected
      : Array.isArray(state?.selected) && typeof state?.tab === 'number'
        ? state.selected[state.tab] ?? 0
        : 0;
  if (listLen <= 0) return 0;
  return Math.max(0, Math.min(rawSel, listLen - 1));
}

/**
 * Render the `[3] Doctor` master panel: filter pills, sort pill, summary header, severity-colored rows,
 * and clickable hitMap regions (`filterPills`, `sortPill`, `rows`).
 */
export function buildDoctorMasterPanel(state, width, height, hitMap = null, opts = {}) {
  const colOffset = opts.colOffset || 0;
  const baseRow = opts.baseRow ?? 4;
  const innerW = Math.max(10, width - 2);
  const innerH = Math.max(4, height - 2);

  const rawAll = getRawDoctorItems(state);
  const list = getDoctorDisplayItems(state);
  const sel = getSelectedIndex(state, list.length);
  const summary = computeSummaryFromState(state, rawAll);

  const filterBadge = state?.filtering
    ? ` ${theme.accent2(`/${asciiVerbatim(sanitizeText(state.filter || ''))}${getUiGlyphs().cursor}`)}`
    : state?.filter
      ? ` ${theme.accent2(`/${asciiVerbatim(sanitizeText(state.filter))}`)}`
      : '';
  const title = c.bold(theme.accent('Doctor')) + filterBadge;
  const rightTitle = list.length > 0 ? theme.muted(`${sel + 1}/${list.length}`) : theme.muted('0');

  const content = [];

  if (state?.loading) {
    content.push('');
    const spinIdx = Number(state.spinIdx || 0);
    const sp = theme.accent(
      typeof opts.spinGlyph === 'string' && opts.spinGlyph.length > 0
        ? opts.spinGlyph
        : getSpinnerFrame(spinIdx)
    );
    content.push(`  ${sp} ${theme.subtle(sanitizeText(state.statusMessage || 'Running diagnostics…'))}`);
    return renderBox({ title, rightTitle, width, height, content, focused: opts.focused ?? true });
  }

  const activeFilter = state?.tabFilter?.doctor || 'all';
  const activeSortId = state?.tabSort?.doctor || DOCTOR_SORTS[0].id;
  const activeSort = DOCTOR_SORTS.find((s) => s.id === activeSortId) || DOCTOR_SORTS[0];
  const sortPillStr = theme.chip(`${getIconMode() === 'ascii' ? '^v' : '↕'} ${activeSort.label} [${activeKey(state, 'global', 's')}]`, theme.accent2);
  const sortPillW = visibleLength(sortPillStr);

  const maxPillsW = Math.max(8, innerW - sortPillW - 3);
  const pillParts = [];
  let pillCol = colOffset + 3;
  if (hitMap) {
    hitMap.filterPills = [];
    hitMap.sortPill = null;
    if (!Array.isArray(hitMap.rows)) hitMap.rows = [];
  }

  for (const f of DOCTOR_FILTERS) {
    const cnt = filterDoctorItemsByCategory(rawAll, f.id).length;
    if (!cnt && f.id !== 'all' && f.id !== activeFilter) continue;
    const labelText = `${f.label} ${cnt}`;
    const rendered = f.id === activeFilter ? theme.tabActive(` ${labelText} `) : theme.chip(labelText, theme.subtle);
    const pw = visibleLength(rendered);
    if (pillCol - (colOffset + 3) + pw > maxPillsW && pillParts.length > 0) break;
    if (hitMap) {
      hitMap.filterPills.push({
        tabId: 'doctor',
        filterId: f.id,
        row: baseRow,
        startCol: pillCol,
        endCol: pillCol + pw - 1,
      });
    }
    pillParts.push(rendered);
    pillCol += pw + 1;
  }

  const leftPills = ' ' + pillParts.join(' ');
  const toolGap = Math.max(1, innerW - visibleLength(leftPills) - sortPillW - 1);
  content.push(truncateVisible(leftPills, Math.max(4, innerW - sortPillW - 2)) + ' '.repeat(toolGap) + sortPillStr + ' ');

  if (hitMap) {
    hitMap.sortPill = {
      tabId: 'doctor',
      row: baseRow,
      startCol: colOffset + Math.max(2, width - sortPillW - 1),
      endCol: colOffset + width - 1,
    };
  }

  const issues = [];
  if (summary.errors) issues.push(theme.err(c.bold(`${icons.error} ${summary.errors} err`)));
  if (summary.warnings) issues.push(theme.warn(`${icons.warn} ${summary.warnings} warn`));
  if (summary.toolchainsReady < summary.toolchainsTotal) {
    issues.push(theme.warn(`(${summary.toolchainsReady}/${summary.toolchainsTotal} tools)`));
  }
  const rt = state?.doctorDiagnostics?.nodeRuntime;
  if (rt?.version && (rt.eol?.isEol || rt.eol?.approaching || rt.status === 'outdated')) {
    const manager = rt.manager?.label;
    const suffix = manager && manager !== 'unknown' ? ` · ${sanitizeText(manager)}` : '';
    issues.push(theme.warn(`node v${sanitizeText(rt.version)}${suffix}`));
  }
  const batchSelCount = countDoctorBatchSelected(state);
  const sumLeft = ` ${issues.join('  ')}${formatDoctorBatchSummaryBadge(state)}`;
  content.push(doctorSummaryRow(state, rawAll, list, batchSelCount, sumLeft, innerW));

  const prefixW = batchSelCount > 0 ? (getIconMode() === 'ascii' ? 6 : 4) : 2;
  const columns = doctorColumns(innerW, prefixW);
  const formatRow = createTableRowFormatter(innerW - prefixW, columns);
  content.push(' '.repeat(prefixW) + theme.muted(formatRow('TYPE', 'ISSUE / CHECK', 'FIX', 'INFO / SIZE')));
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));

  const rowCap = Math.max(1, innerH - 4);
  const scrollStart = Math.max(0, Math.min(sel - Math.floor(rowCap / 2), Math.max(0, list.length - rowCap)));
  const visible = list.slice(scrollStart, scrollStart + rowCap);

  if (hitMap && visible.length > 0) {
    const firstDataRow = baseRow + 4;
    for (let i = 0; i < visible.length; i++) {
      hitMap.rows.push({ idx: scrollStart + i, row: firstDataRow + i, startCol: colOffset + 2, endCol: colOffset + width - 1 });
    }
  }

  if (list.length === 0) {
    content.push('');
    if (state?.filter || activeFilter !== 'all') {
      content.push(`  ${theme.muted('No diagnostic items match the active filter.')}`);
    } else {
      content.push(`  ${theme.ok(`${icons.check} All clean — no install, config, MCP/LSP, PATH, or cache issues found.`)}`);
      content.push('');
      content.push(`  ${theme.keyCap(activeKey(state, 'doctor', 'B'))} ${theme.subtle('batch native doctors')}   ${theme.keyCap(activeKey(state, 'doctor', 'c'))} ${theme.subtle('copy redacted report')}`);
    }
  } else {
    for (let i = 0; i < visible.length; i++) {
      const idx = scrollStart + i;
      const it = visible[i];
      const isSel = idx === sel;
      const badge = doctorKindBadge(it);
      const prefix = formatDoctorBatchRowPrefix(state, it, isSel, batchSelCount);
      const cleanTitle = sanitizeText(it.title || it.kind || '');
      const cleanSub = sanitizeText(it.subtitle || '');
      if (hitMap?.hoverTargets) {
        const cell = hoverCells(hitMap, 'doctor', it, baseRow + 4 + i, colOffset + 2 + prefixW, colOffset + width - 1);
        const tier = it.kind === 'path-pending-restart' ? 'info' : resolveItemFixTier(it);
        const fix = tier === 'safe-auto' ? 'Automatic fix available. Select the row to review it.'
          : tier === 'confirm-with-diff' ? 'Select the row to review the diff before approval.'
          : tier === 'info' ? 'Restart the terminal to apply PATH changes.'
          : 'Manual steps needed. Open the details for instructions.';
        tableCells(cell, formatRow.columns, [
          ['status', normalizeSeverity(it.severity) + ' finding. Open the details to review it.'],
          ['issue', it.title, true], ['tier', fix], ['info', it.subtitle, true],
        ]);
      }
      const titleStyled = isSel ? c.bold(theme.text(cleanTitle)) : theme.text(cleanTitle);
      const line = prefix + formatRow(badge, titleStyled, doctorFixTierBadge(it), theme.muted(cleanSub));
      content.push(isSel ? paintSelectedRow(line, innerW) : truncateVisible(line, innerW));
    }
  }

  const scrollbar = list.length > rowCap ? { offset: scrollStart, visible: rowCap, total: list.length } : null;
  return renderBox({ title, rightTitle, width, height, content, focused: opts.focused ?? true, scrollbar });
}
