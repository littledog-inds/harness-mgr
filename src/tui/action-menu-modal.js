import { activeKey } from '../keybindings.js';
import {
  c,
  theme,
  BOX,
  truncateVisible,
  visibleLength,
  getUiGlyphs,
  paintSelectedRow,
  renderBox,
  sanitizeText,
  icons,
} from '../ansi.js';
import { normalizeAsciiChrome } from './ascii-chrome.js';
import { buildModalFooter } from './primitives.js';
import { getActionMenuEntries, getActionMenuRows, hasMoreOptions, MORE_OPTIONS_LABEL } from './action-menu-model.js';

/** Digit shortcuts stop at 9: rows past it get no `[10]` label they could never reach. */
const MAX_DIGIT_KEYS = 9;

/**
 * @param {any} act
 * @param {boolean} isAscii
 * @param {any} state
 * @param {string} tab
 * @returns {string}
 */
function formatActionTail(act, isAscii, state, tab) {
  /** @type {string[]} */
  const shortcuts = Array.isArray(act?.shortcuts) ? act.shortcuts : [];
  const detail = act?.shortcuts ? act.detail : act?.hint;
  const keycaps = shortcuts.map((k) => {
    const label = act.isMoreOptions ? k : activeKey(state, tab, k);
    return theme.keyCap(normalizeAsciiChrome(label, isAscii));
  }).join(theme.subtle('/'));
  const detailText = typeof detail === 'string' && detail ? theme.muted(normalizeAsciiChrome(detail, isAscii)) : '';
  return [keycaps, detailText].filter(Boolean).map((s) => ` ${s}`).join('');
}

/**
 * @param {boolean} assembled
 * @param {boolean} inMore
 * @param {boolean} withMore
 * @param {string} numRange
 * @param {ReturnType<typeof getUiGlyphs>} g
 * @returns {string[]}
 */
function buildFooterCandidates(assembled, inMore, withMore, numRange, g) {
  const arrows = theme.keyCap(g.arrowsUD);
  const nums = theme.keyCap(numRange);
  const run = `${theme.keyCap('Enter')} ${c.bold(theme.ok('Run'))}`;
  const exit = inMore
    ? `${theme.keyCap('Esc')}/${theme.keyCap(g.arrowL)} ${theme.subtle('Back')}`
    : `${theme.keyCap('Esc')} ${theme.subtle('Cancel')}`;
  const exitShort = inMore ? `${theme.keyCap('Esc')} ${theme.subtle('Back')}` : `${theme.keyCap('Esc')} ${theme.subtle('Cancel')}`;
  const more = assembled && withMore && !inMore ? `  ${theme.keyCap('m')} ${theme.subtle('More')}` : '';
  return [
    ` ${arrows} / ${nums} ${theme.subtle('select')}  ${run}${more}  ${exit}`,
    ` ${arrows}/${nums} ${theme.subtle('pick')}  ${run}${more}  ${exit}`,
    ` ${arrows} ${run}${more}  ${exitShort}`,
    ` ${arrows} ${run}  ${exitShort}`,
  ];
}

/**
 * Renders the Enter action menu (#751): a compact primary view, or the sectioned `More options`
 * submenu with `Item` / `Tab` headers. Plain picker menus (no `assembled` flag) render flat.
 * `meta.items` maps each visible selectable entry to its row offset below `meta.rowTop`;
 * `meta.headerOffsets` lists the offsets of the visible section headers.
 * @param {any} menu
 * @param {number} totalW
 * @param {number | null} [totalH]
 * @param {Record<string, any> | null} [meta]
 * @param {any} [state]
 * @returns {string[]}
 */
export function buildActionMenuModal(menu, totalW, totalH = null, meta = null, state = null) {
  const safeW = Math.max(24, Math.floor(Number(totalW) || 80));
  const boxW = Math.min(safeW, Math.max(Math.min(54, safeW), safeW - 12), 72);
  const innerW = Math.max(16, boxW - 2);
  const g = getUiGlyphs();
  const assembled = Boolean(menu?.assembled);
  const inMore = assembled && menu.view === 'more';
  const entries = getActionMenuEntries(menu);
  const rows = getActionMenuRows(menu);
  const sel = entries.length > 0 ? Math.max(0, Math.min(Number(menu?.selected) || 0, entries.length - 1)) : 0;
  const selRow = Math.max(0, rows.findIndex((r) => r.kind === 'action' && r.idx === sel));

  const hasSubtitle = Boolean(menu?.subtitle);
  const headerRows = hasSubtitle ? 3 : 1; // leading blank + optional (subtitle + blank)
  const hasMaxH = Number.isFinite(totalH) && Number(totalH) > 0;
  const safeH = hasMaxH ? Math.max(7, Math.floor(Number(totalH))) : null;
  const tightFooter = safeH !== null && safeH < headerRows + 1 + 4 + 2;
  const footerRows = tightFooter ? 3 : 4; // [blank] + rule + footer + [blank]
  const maxVisible =
    safeH !== null
      ? Math.max(1, Math.min(Math.max(1, rows.length), safeH - 2 - headerRows - footerRows))
      : Math.max(1, rows.length);

  let visibleStart =
    rows.length > maxVisible ? Math.max(0, Math.min(selRow - Math.floor(maxVisible / 2), rows.length - maxVisible)) : 0;
  // Keep a section header attached to its first action when the window would cut it off.
  // With a single visible row the header would push the selected action out of view, so skip it then.
  if (maxVisible > 1 && visibleStart > 0 && visibleStart === selRow && rows[selRow - 1]?.kind === 'header') {
    visibleStart -= 1;
  }
  const visibleRows = rows.slice(visibleStart, visibleStart + maxVisible);

  const content = [''];
  if (hasSubtitle) {
    content.push(' ' + truncateVisible(theme.muted(normalizeAsciiChrome(menu.subtitle, g.isAscii)), innerW - 2));
    content.push('');
  }
  const rowTop = 1 + content.length; // 0-based row inside rendered box (row 0 = top border)
  const moreGlyph = g.isAscii ? '>' : '▸';
  /** @type {Array<{ idx: number, rowOffset: number }>} */
  const items = [];
  /** @type {number[]} */
  const headerOffsets = [];
  visibleRows.forEach((row, i) => {
    if (row.kind === 'header') {
      headerOffsets.push(i);
      const label = c.bold(theme.subtle(row.label));
      const ruleW = Math.max(0, innerW - 4 - visibleLength(row.label) - 1);
      content.push(truncateVisible(`  ${label} ${theme.border(BOX.h.repeat(ruleW))}`, innerW));
      return;
    }
    const { idx, action: act } = row;
    items.push({ idx, rowOffset: i });
    const isSel = idx === sel;
    const prefix = isSel ? theme.accent(` ${icons.pointer} `) : '   ';
    const num = idx < MAX_DIGIT_KEYS ? theme.accent(`[${idx + 1}] `) : '    ';
    const rawLabel = act?.isMoreOptions
      ? `${MORE_OPTIONS_LABEL} ${moreGlyph}`
      : normalizeAsciiChrome(sanitizeText(String(act?.label ?? '')), g.isAscii);
    const styled = act?.destructive ? theme.warn(rawLabel) : theme.text(rawLabel);
    const lbl = isSel ? c.bold(styled) : styled;
    const line = prefix + num + lbl + formatActionTail(act, g.isAscii, state, assembled ? menu.tab : '');
    content.push(isSel ? paintSelectedRow(line, innerW) : truncateVisible(line, innerW));
  });
  if (!tightFooter) content.push('');
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
  const maxNumKey = Math.min(MAX_DIGIT_KEYS, Math.max(1, entries.length));
  const numRange = maxNumKey > 1 ? `1-${maxNumKey}` : '1';
  const footerCandidates = buildFooterCandidates(assembled, inMore, hasMoreOptions(menu), numRange, g);
  content.push(buildModalFooter(footerCandidates, innerW));
  content.push('');

  if (meta && typeof meta === 'object') {
    meta.visibleStart = items.length > 0 ? items[0].idx : 0;
    meta.visibleCount = items.length;
    meta.rowTop = rowTop;
    meta.items = items;
    meta.headerOffsets = headerOffsets;
  }

  const boxH = safeH !== null ? Math.min(safeH, content.length + 2) : content.length + 2;
  const scrollbar = rows.length > maxVisible ? { offset: visibleStart, visible: maxVisible, total: rows.length } : null;
  const rightTitle = entries.length > 0 && rows.length > maxVisible ? theme.muted(`${sel + 1}/${entries.length}`) : '';
  const titleText = normalizeAsciiChrome(menu?.title, g.isAscii);
  const crumb = inMore ? ` ${g.sep} ${MORE_OPTIONS_LABEL}` : '';

  return renderBox({
    title: c.bold(theme.accent(`Actions ${g.sep} ${titleText}${crumb}`)),
    rightTitle,
    width: boxW,
    height: boxH,
    content: content.slice(0, Math.max(1, boxH - 2)),
    focused: true,
    scrollbar,
  });
}

export function addActionMenuHitRegions(hitMap, placement, menuMeta) {
  const firstActionRow = 3 + placement.topPad + menuMeta.rowTop;
  // Section headers in `More options` (#751) are not clickable: map only the selectable rows.
  for (const { idx, rowOffset } of menuMeta.items) {
    hitMap.modalItems.push({
      idx,
      rowStart: firstActionRow + rowOffset,
      rowEnd: firstActionRow + rowOffset,
      startCol: placement.leftPad + 2,
      endCol: placement.leftPad + placement.modalW - 1,
    });
  }
  // Header rows are inside the modal: a click there must not count as an outside click.
  hitMap.actionMenuHeaderRows = menuMeta.headerOffsets.map((off) => ({
    row: firstActionRow + off,
    startCol: placement.leftPad + 1,
    endCol: placement.leftPad + placement.modalW,
  }));
}
