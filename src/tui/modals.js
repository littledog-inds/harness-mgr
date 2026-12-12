import os from 'node:os';
import { resolveDiagnosticScope, DIAGNOSTIC_SCOPE_LABELS } from '../diagnostic-scope.js';
import { IS_WIN } from '../platform.js';
import {
  c,
  theme,
  BOX,
  SPINNER_FRAMES,
  padRight,
  truncateVisible,
  visibleLength,
  stripAnsi,
  sliceVisible,
  segmentGraphemes,
  isColorEnabled,
  getIconMode,
  getUiGlyphs,
  paintSelectedRow,
  wrapText,
  renderBox,
  renderProgressBar,
  sanitizeText,
  icons,
  listThemes,
  renderThemeSwatches,
  compositeCenteredOverlay,
} from '../ansi.js';
import { formatBytes } from '../updater.js';
import { renderSideBySideDiff, renderUnifiedDiff } from '../diff.js';

/**
 * Shared internal footer for all Detail Popup variants (Installed/Discover, Doctor, Ecosystem).
 * Guarantees consistent key ordering, ASCII fallback, and compact narrow-terminal fit.
 */
export function buildDetailPopupFooter(innerW) {
  const g = getUiGlyphs();
  const candidates = [
    ` ${theme.keyCap(g.arrowsUD)} ${theme.subtle('Scroll')}  ${theme.keyCap('Enter')} ${c.bold(theme.ok('Actions'))}  ${theme.keyCap('c')} ${theme.subtle('Copy')}  ${theme.keyCap('B')} ${theme.subtle('Bug')}  ${theme.keyCap('Esc')}/${theme.keyCap('Space')} ${theme.subtle('Close')}`,
    ` ${theme.keyCap(g.arrowsUD)} ${theme.subtle('Scroll')}  ${theme.keyCap('Enter')} ${c.bold(theme.ok('Actions'))}  ${theme.keyCap('c')} ${theme.subtle('Copy')}  ${theme.keyCap('B')} ${theme.subtle('Bug')}  ${theme.keyCap('Esc')} ${theme.subtle('Close')}`,
    ` ${theme.keyCap(g.arrowsUD)} ${theme.subtle('Scroll')}  ${theme.keyCap('Enter')} ${c.bold(theme.ok('Actions'))}  ${theme.keyCap('c')} ${theme.subtle('Copy')}  ${theme.keyCap('Esc')} ${theme.subtle('Close')}`,
    // Narrow popups keep the scroll hint first (#370): drop Copy, then Close, before Scroll.
    ` ${theme.keyCap(g.arrowsUD)} ${theme.subtle('Scroll')}  ${theme.keyCap('Enter')} ${c.bold(theme.ok('Actions'))}  ${theme.keyCap('Esc')} ${theme.subtle('Close')}`,
    ` ${theme.keyCap(g.arrowsUD)} ${theme.subtle('Scroll')}  ${theme.keyCap('Enter')} ${c.bold(theme.ok('Actions'))}`,
    ` ${theme.keyCap(g.arrowsUD)} ${theme.subtle('Scroll')}  ${theme.keyCap('Esc')} ${theme.subtle('Close')}`,
  ];
  const line = candidates.find((cand) => visibleLength(cand) <= innerW) || candidates[candidates.length - 1];
  return truncateVisible(line, innerW);
}

/** @returns {any} */
export function renderCenteredOverlay(totalW, totalH, modalLines, withMeta = false, bgLines = null, opts = {}) {
  if (Array.isArray(bgLines)) {
    return compositeCenteredOverlay(bgLines, modalLines, totalW, totalH, {
      withMeta,
      shadow: opts?.shadow,
    });
  }
  const fullModalH = modalLines.length;
  const modalH = Math.min(totalH, fullModalH);
  const modalW = modalLines[0] ? visibleLength(modalLines[0]) : 40;
  const topPad = Math.max(0, Math.floor((totalH - modalH) / 2));
  const leftPadLen = Math.max(0, Math.floor((totalW - modalW) / 2));
  const leftPad = ' '.repeat(leftPadLen);

  const out = [];
  for (let i = 0; i < topPad; i++) out.push('');
  for (const l of modalLines) out.push(leftPad + l);
  while (out.length < totalH) out.push('');
  const sliced = out.slice(0, totalH);
  return withMeta ? { lines: sliced, topPad, leftPad: leftPadLen, modalW, modalH, fullModalH } : sliced;
}

export function buildActionMenuModal(menu, totalW, totalH = null, meta = null) {
  const safeW = Math.max(24, Math.floor(Number(totalW) || 80));
  const boxW = Math.min(safeW, Math.max(Math.min(54, safeW), safeW - 12), 72);
  const innerW = Math.max(16, boxW - 2);
  const g = getUiGlyphs();
  const actions = Array.isArray(menu?.actions) ? menu.actions : [];
  const sel = actions.length > 0 ? Math.max(0, Math.min(menu.selected || 0, actions.length - 1)) : 0;

  const hasSubtitle = Boolean(menu?.subtitle);
  const headerRows = hasSubtitle ? 3 : 1; // leading blank + optional (subtitle + blank)
  const hasMaxH = Number.isFinite(totalH) && totalH > 0;
  const safeH = hasMaxH ? Math.max(7, Math.floor(totalH)) : null;
  const tightFooter = safeH !== null && safeH < headerRows + 1 + 4 + 2;
  const footerRows = tightFooter ? 3 : 4; // [blank] + rule + footer + [blank]
  const maxVisible =
    safeH !== null
      ? Math.max(1, Math.min(Math.max(1, actions.length), safeH - 2 - headerRows - footerRows))
      : Math.max(1, actions.length);

  const visibleStart =
    actions.length > maxVisible
      ? Math.max(0, Math.min(sel - Math.floor(maxVisible / 2), actions.length - maxVisible))
      : 0;
  const visibleActions = actions.slice(visibleStart, visibleStart + maxVisible);

  const content = [''];
  if (hasSubtitle) {
    content.push(' ' + truncateVisible(theme.muted(normalizeAsciiChrome(menu.subtitle, g.isAscii)), innerW - 2));
    content.push('');
  }
  const rowTop = 1 + content.length; // 0-based row inside rendered box (row 0 = top border)
  for (let i = 0; i < visibleActions.length; i++) {
    const idx = visibleStart + i;
    const act = visibleActions[i];
    const isSel = idx === sel;
    const prefix = isSel ? theme.accent(` ${icons.pointer} `) : '   ';
    const num = theme.accent(`[${idx + 1}] `);
    const lbl = isSel ? c.bold(theme.text(act.label)) : theme.text(act.label);
    const hint = act.hint ? `  ${theme.muted(sanitizeText(act.hint))}` : '';
    const line = prefix + num + lbl + hint;
    content.push(isSel ? paintSelectedRow(line, innerW) : truncateVisible(line, innerW));
  }
  if (!tightFooter) content.push('');
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
  const maxNumKey = Math.min(9, Math.max(1, actions.length));
  const numRange = maxNumKey > 1 ? `1-${maxNumKey}` : '1';
  const footerCandidates = [
    ` ${theme.keyCap(g.arrowsUD)} / ${theme.keyCap(numRange)} ${theme.subtle('select')}   ` +
      `${theme.keyCap('Enter')} ${c.bold(theme.ok('Run'))}   ${theme.keyCap('Esc')} ${theme.subtle('Cancel')}`,
    ` ${theme.keyCap(g.arrowsUD)}/${theme.keyCap(numRange)} ${theme.subtle('pick')}  ` +
      `${theme.keyCap('Enter')} ${c.bold(theme.ok('Run'))}  ${theme.keyCap('Esc')} ${theme.subtle('Cancel')}`,
    ` ${theme.keyCap(g.arrowsUD)} ${theme.keyCap('Enter')} ${c.bold(theme.ok('Run'))} ${theme.keyCap('Esc')} ${theme.subtle('Cancel')}`,
  ];
  const footerLine =
    footerCandidates.find((cand) => visibleLength(cand) <= innerW) ||
    footerCandidates[footerCandidates.length - 1];
  content.push(truncateVisible(footerLine, innerW));
  content.push('');

  if (meta && typeof meta === 'object') {
    meta.visibleStart = visibleStart;
    meta.visibleCount = visibleActions.length;
    meta.rowTop = rowTop;
  }

  const boxH = safeH !== null ? Math.min(safeH, content.length + 2) : content.length + 2;
  const scrollbar =
    actions.length > maxVisible ? { offset: visibleStart, visible: maxVisible, total: actions.length } : null;
  const rightTitle = actions.length > maxVisible ? theme.muted(`${sel + 1}/${actions.length}`) : '';

  return renderBox({
    title: c.bold(theme.accent(`Actions ${g.sep} ${normalizeAsciiChrome(menu.title, g.isAscii)}`)),
    rightTitle,
    width: boxW,
    height: boxH,
    content: content.slice(0, Math.max(1, boxH - 2)),
    focused: true,
    scrollbar,
  });
}

export function buildDedupePickerModal(pk, totalW, totalH = null, meta = null) {
  const safeW = Math.max(24, Math.floor(Number(totalW) || 80));
  const boxW = Math.min(safeW, Math.max(Math.min(64, safeW), safeW - 8), 86);
  const innerW = Math.max(16, boxW - 2);
  const g = getUiGlyphs();
  const copies = Array.isArray(pk?.copies) ? pk.copies : [];
  const sel = copies.length > 0 ? Math.max(0, Math.min(pk?.selected || 0, copies.length - 1)) : 0;

  const hasMaxH = Number.isFinite(totalH) && totalH > 0;
  const safeH = hasMaxH ? Math.max(8, Math.floor(totalH)) : null;
  const tight = safeH !== null && safeH < 13;
  const headerRows = tight ? 1 : 3; // [blank] + subtitle + [blank]
  const footerRows = tight ? 2 : 4; // [blank] + rule + footer + [blank]
  const maxVisible =
    safeH !== null
      ? Math.max(1, Math.min(Math.max(1, copies.length), Math.floor((safeH - 2 - headerRows - footerRows) / 2)))
      : Math.max(1, copies.length);

  const visibleStart =
    copies.length > maxVisible
      ? Math.max(0, Math.min(sel - Math.floor(maxVisible / 2), copies.length - maxVisible))
      : 0;
  const visibleCopies = copies.slice(visibleStart, visibleStart + maxVisible);

  const subtitleText =
    typeof pk?.subtitle === 'string' && pk.subtitle.trim()
      ? sanitizeText(pk.subtitle)
      : 'Choose which installation to KEEP (all other copies will be removed):';
  const content = tight
    ? [truncateVisible(' ' + theme.subtle(subtitleText), innerW)]
    : ['', truncateVisible(' ' + theme.subtle(subtitleText), innerW), ''];
  const rowTop = 1 + content.length; // 0-based row inside rendered box (row 0 = top border)

  for (let i = 0; i < visibleCopies.length; i++) {
    const idx = visibleStart + i;
    const cp = visibleCopies[i];
    const isSel = idx === sel;
    const prefix = isSel ? theme.accent(` ${icons.pointer} `) : '   ';
    const roleBadge =
      cp.role === 'ACTIVE'
        ? theme.ok('ACTIVE')
        : cp.role === 'SHADOWED'
          ? theme.warn('SHADOW')
          : theme.warn('DUP   ');
    const sz = cp.sizeBytes ? theme.muted(` (${formatBytes(cp.sizeBytes)})`) : '';
    const recTag = cp.recommended ? theme.ok(' [recommended]') : '';
    const manTag = cp.removable === false ? theme.muted(' [manual]') : '';
    const line1 =
      prefix +
      theme.accent(`[${idx + 1}] `) +
      roleBadge +
      '  ' +
      (isSel ? c.bold(theme.text(sanitizeText(cp.source))) : theme.text(sanitizeText(cp.source))) +
      '  ' +
      theme.subtle(`v${sanitizeText(cp.version || g.dash)}`) +
      sz +
      recTag +
      manTag;
    const line2 = '       ' + theme.muted(sanitizeText(cp.path));
    content.push(isSel ? paintSelectedRow(line1, innerW) : truncateVisible(line1, innerW));
    content.push(truncateVisible(line2, innerW));
  }

  if (!tight) content.push('');
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
  const maxCopyKey = Math.min(9, Math.max(1, copies.length));
  const copyRange = maxCopyKey > 1 ? `1-${maxCopyKey}` : '1';
  const footerCandidates = [
    ` ${theme.keyCap(g.arrowsUD)} / ${theme.keyCap(copyRange)} ${theme.subtle('select copy to keep')}   ` +
      `${theme.keyCap('Enter')} ${c.bold(theme.ok('Continue'))}   ${theme.keyCap('Esc')} ${theme.subtle('Cancel')}`,
    ` ${theme.keyCap(g.arrowsUD)}/${theme.keyCap(copyRange)} ${theme.subtle('pick')}  ` +
      `${theme.keyCap('Enter')} ${c.bold(theme.ok('Keep'))}  ${theme.keyCap('Esc')} ${theme.subtle('Cancel')}`,
    ` ${theme.keyCap(g.arrowsUD)} ${theme.keyCap('Enter')} ${c.bold(theme.ok('Keep'))} ${theme.keyCap('Esc')} ${theme.subtle('Cancel')}`,
  ];
  const footerLine =
    footerCandidates.find((cand) => visibleLength(cand) <= innerW) ||
    footerCandidates[footerCandidates.length - 1];
  content.push(truncateVisible(footerLine, innerW));
  if (!tight) content.push('');

  if (meta && typeof meta === 'object') {
    meta.visibleStart = visibleStart;
    meta.visibleCount = visibleCopies.length;
    meta.rowTop = rowTop;
    meta.maxVisible = maxVisible;
  }

  const boxH = safeH !== null ? Math.min(safeH, content.length + 2) : content.length + 2;
  const scrollbar =
    copies.length > maxVisible ? { offset: visibleStart, visible: maxVisible, total: copies.length } : null;
  const rightTitle =
    copies.length > maxVisible
      ? theme.muted(`${sel + 1}/${copies.length} installs`)
      : theme.muted(`${copies.length} installs`);

  const modalTitle =
    typeof pk?.title === 'string' && pk.title.trim()
      ? normalizeAsciiChrome(pk.title, g.isAscii)
      : `Deduplicate ${g.sep} ${normalizeAsciiChrome(pk?.harness?.name || '', g.isAscii)}`;

  return renderBox({
    title: c.bold(theme.warn(modalTitle)),
    rightTitle,
    width: boxW,
    height: boxH,
    content: content.slice(0, Math.max(1, boxH - 2)),
    focused: true,
    scrollbar,
  });
}

function wrapLiteralByWidth(plainText, maxWidth) {
  const safe = sanitizeText(String(plainText ?? ''));
  const w = Math.max(4, Math.floor(Number(maxWidth) || 12));
  if (visibleLength(safe) <= w) return [safe];
  const out = [];
  let cur = '';
  let curW = 0;
  for (const grapheme of segmentGraphemes(safe)) {
    const gw = visibleLength(grapheme);
    if (cur && curW + gw > w) {
      out.push(cur);
      cur = grapheme;
      curW = gw;
    } else {
      cur += grapheme;
      curW += gw;
    }
  }
  if (cur) out.push(cur);
  return out.length > 0 ? out : [''];
}

/**
 * Wrap styled text runs to `width` cells on grapheme boundaries; each run keeps its style on
 * every line it spans.
 *
 * @param {Array<{ text: string, style?: ((s: string) => string) | null }>} runs
 * @param {number} width
 * @returns {string[]}
 */
function wrapStyledRuns(runs, width) {
  const w = Math.max(4, Math.floor(width));
  const lines = [];
  let line = '';
  let lineW = 0;
  let buf = '';
  /** @type {((s: string) => string) | null} */
  let bufStyle = null;
  const flushRun = () => {
    if (buf) line += bufStyle ? bufStyle(buf) : buf;
    buf = '';
  };
  for (const run of runs) {
    flushRun();
    bufStyle = run.style || null;
    for (const grapheme of segmentGraphemes(sanitizeText(run.text))) {
      const gw = visibleLength(grapheme);
      if (lineW > 0 && lineW + gw > w) {
        flushRun();
        lines.push(line);
        line = '';
        lineW = 0;
        if (grapheme === ' ') continue;
      }
      buf += grapheme;
      lineW += gw;
    }
  }
  flushRun();
  if (line) lines.push(line);
  return lines.length > 0 ? lines : [''];
}

/**
 * Checkbox rows for a confirm modal that carries `toggles` (e.g. the MCP harness picker, #613).
 * Digits 1-9 toggle a row and `a` toggles all; the keypress handler passes the rows to `onConfirm`.
 * With `width`, a row wider than `width` wraps under its label with a hanging indent and keeps
 * the styled `[x] [N]` prefix (#690).
 *
 * @param {{ toggles?: Array<{ label: string, note?: string, checked: boolean }>, togglesTitle?: string } | null | undefined} cf
 * @param {number} [width]
 * @returns {string[]}
 */
export function buildConfirmToggleLines(cf, width = Infinity) {
  const rows = Array.isArray(cf?.toggles) ? cf.toggles.slice(0, 9) : [];
  if (rows.length === 0) return [];
  const out = ['', theme.subtle(cf?.togglesTitle || 'Options (1-9 toggle, a = all):')];
  rows.forEach((t, i) => {
    const prefix = `${t.checked ? theme.ok('[x]') : theme.muted('[ ]')} ${theme.keyCap(String(i + 1))} `;
    const label = sanitizeText(String(t.label || ''));
    const note = t.note ? sanitizeText(String(t.note)) : '';
    const line = `${prefix}${label}${note ? ` ${theme.muted(note)}` : ''}`;
    if (!Number.isFinite(width) || visibleLength(line) <= width) {
      out.push(line);
      return;
    }
    const prefixW = visibleLength(prefix);
    const runs = [{ text: label }, ...(note ? [{ text: ` ${note}`, style: theme.muted }] : [])];
    const hang = ' '.repeat(prefixW);
    wrapStyledRuns(runs, width - prefixW).forEach((part, j) => out.push(`${j === 0 ? prefix : hang}${part}`));
  });
  return out;
}

export function buildConfirmModal(cf, totalW, maxH = null, meta = null) {
  const safeW = Math.max(24, Math.floor(Number(totalW) || 80));
  const boxW = Math.min(safeW, Math.max(Math.min(54, safeW), safeW - 10), 78);
  const innerW = Math.max(16, boxW - 2);
  const isAscii = getIconMode() === 'ascii';
  const isDestructive = Boolean(cf?.destructive);
  const sel =
    typeof cf?.selected === 'number'
      ? cf.selected === 1
        ? 1
        : 0
      : isDestructive
        ? 1
        : 0; // 0 = Confirm & Run, 1 = Cancel
  const bodyWrapW = Math.max(12, innerW - 2);
  const rawLines = [...(Array.isArray(cf?.lines) ? cf.lines : []), ...buildConfirmToggleLines(cf, bodyWrapW)];
  const allBodyLines = [];
  for (const raw of rawLines) {
    if (!raw) {
      allBodyLines.push('');
      continue;
    }
    const subLines = String(raw).split(/\r?\n/);
    for (const sub of subLines) {
      if (!sub) {
        allBodyLines.push('');
      } else if (visibleLength(sub) <= bodyWrapW) {
        allBodyLines.push(' ' + sub);
      } else {
        for (const wl of wrapLiteralByWidth(stripAnsi(sub), bodyWrapW)) {
          allBodyLines.push(' ' + theme.text(wl));
        }
      }
    }
  }
  if (Number.isInteger(cf?.overflowCount) && cf.overflowCount > 0) {
    const ellipsis = isAscii ? '...' : '…';
    allBodyLines.push(' ' + theme.muted(`${ellipsis} and ${cf.overflowCount} more`));
  }

  let bodyLines = allBodyLines;
  let rightTitle = '';
  let maxScroll = 0;
  let scrollOff = 0;
  let maxBodyLines = allBodyLines.length;

  if (Number.isFinite(maxH) && maxH > 0) {
    // Fixed modal chrome: top border (1) + leading blank (1) + footer blank (1) + separator (1) + buttons (1) + trailing blank (1) + bottom border (1) = 7
    maxBodyLines = Math.max(0, Math.floor(maxH) - 7);
    if (allBodyLines.length > maxBodyLines) {
      maxScroll = Math.max(0, allBodyLines.length - maxBodyLines);
      scrollOff = Math.max(0, Math.min(Math.floor(Number(cf?.scrollOffset) || 0), maxScroll));
      bodyLines = maxBodyLines > 0 ? allBodyLines.slice(scrollOff, scrollOff + maxBodyLines) : [];
      if (maxBodyLines > 0) {
        const endRow = Math.min(allBodyLines.length, scrollOff + maxBodyLines);
        const scrollArrows = isAscii ? '^v' : '↑↓';
        rightTitle = theme.muted(`${scrollOff + 1}-${endRow}/${allBodyLines.length} (${scrollArrows})`);
      }
    }
  }

  const content = ['', ...bodyLines, '', ' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2)))];
  const yesBtn =
    sel === 0
      ? isDestructive && isColorEnabled()
        ? c.inverse(c.bold(theme.err(` ${icons.pointer} [y] Confirm & Run `)))
        : theme.tabActive(` ${icons.pointer} [y] Confirm & Run `)
      : ` ${theme.keyCap('y')} ${isDestructive ? theme.err('Confirm & Run') : theme.ok('Confirm & Run')} `;
  const noBtn =
    sel === 1
      ? theme.tabActive(` ${icons.pointer} [n] Cancel `)
      : ` ${theme.keyCap('n')} ${theme.subtle('Cancel')} `;
  const navArrows = isAscii ? '<>' : '←→';
  const scrollArrows = isAscii ? '^v' : '↑↓';
  const sepDot = isAscii ? '|' : '·';
  const navHint = maxScroll > 0 ? `${scrollArrows} scroll ${sepDot} ${navArrows} / Enter` : `${navArrows} / Enter`;
  const lead = ' ';
  const wideGap = '   ';
  const tightGap = ' ';
  const fullLine = `${lead}${yesBtn}${wideGap}${noBtn}${wideGap}${theme.muted(navHint)}`;
  // Keep a compact scroll cue whenever the body scrolls (#690).
  const midHint = maxScroll > 0 ? `${scrollArrows} ${navArrows}` : navArrows;
  const midLine = `${lead}${yesBtn}${tightGap}${noBtn}${tightGap}${theme.muted(midHint)}`;
  const shortLine = `${lead}${yesBtn}${tightGap}${noBtn}${tightGap}${theme.muted('y/n')}`;
  const useWide = visibleLength(fullLine) <= innerW;
  const useMid = !useWide && visibleLength(midLine) <= innerW;
  const useShort = !useWide && !useMid && visibleLength(shortLine) <= innerW;
  const gap = useWide ? wideGap : tightGap;
  const btnRow = useWide ? fullLine : useMid ? midLine : useShort ? shortLine : `${lead}${yesBtn}${tightGap}${noBtn}`;
  const yesStartOff = visibleLength(lead);
  const yesW = visibleLength(yesBtn);
  const noStartOff = yesStartOff + yesW + visibleLength(gap);
  const noW = visibleLength(noBtn);
  const btnRowOffset = 1 + content.length; // 0-based row inside rendered box (row 0 = top border)
  content.push(truncateVisible(btnRow, innerW));
  content.push('');

  if (meta && typeof meta === 'object') {
    meta.maxScroll = maxScroll;
    meta.btnRowOffset = btnRowOffset;
    meta.confirmBtnRange = {
      start: 1 + yesStartOff,
      end: Math.min(innerW, 1 + yesStartOff + yesW - 1),
    };
    meta.cancelBtnRange = {
      start: 1 + noStartOff,
      end: Math.min(innerW, 1 + noStartOff + noW - 1),
    };
  }

  const titleColor = isDestructive ? theme.err : theme.warn;
  // Top border: `─ title ─…─ rightTitle ─`; cap a long title so the scroll position never clips (#690).
  const titleMaxW = rightTitle ? innerW - visibleLength(rightTitle) - 7 : innerW - 3;
  const titleText = truncateVisible(`Confirm ${sepDot} ${normalizeAsciiChrome(cf?.title || '', isAscii)}`, Math.max(8, titleMaxW));
  return renderBox({
    title: c.bold(titleColor(titleText)),
    rightTitle,
    width: boxW,
    height: content.length + 2,
    content,
    focused: true,
    ...(maxScroll > 0
      ? { scrollbar: { offset: scrollOff, visible: maxBodyLines, total: allBodyLines.length } }
      : {}),
  });
}

export function buildThemeModal(tm, totalW, totalH) {
  const safeW = Math.max(40, Math.floor(Number(totalW) || 80));
  const safeH = Math.max(8, Math.floor(Number(totalH) || 24));
  const boxW = Math.min(safeW, Math.max(Math.min(58, safeW), Math.min(82, safeW - 10)));
  const innerW = Math.max(20, boxW - 2);
  const g = getUiGlyphs();
  const themes = tm.themes || listThemes();
  const sel = themes.length > 0 ? Math.max(0, Math.min(tm.selected || 0, themes.length - 1)) : 0;
  // Fixed chrome: top border (1) + header (1) + rule (1) + rule (1) + footer (1) + bottom border (1) = 6
  const maxVisible = Math.max(1, Math.min(Math.max(1, themes.length), safeH - 6));
  const scrollStart = Math.max(0, Math.min(sel - Math.floor(maxVisible / 2), Math.max(0, themes.length - maxVisible)));
  const visible = themes.slice(scrollStart, scrollStart + maxVisible);

  const content = [
    truncateVisible(` ${theme.subtle(`Live preview active ${g.dash} move ${g.arrowsUD} to try themes, Enter to save, Esc to revert.`)}`, innerW),
    ' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))),
  ];

  const swW = 7;
  const modeW = 7;
  const hasCustom = themes.some((t) => t?.custom === true);
  const nameW = hasCustom
    ? Math.min(30, Math.max(20, innerW - swW - modeW - 14))
    : Math.min(24, Math.max(14, innerW - swW - modeW - 10));
  for (let i = 0; i < visible.length; i++) {
    const idx = scrollStart + i;
    const t = visible[i];
    const isSel = idx === sel;
    const isOrig = t.id === tm.originalThemeId;
    const isCustom = t.custom === true;
    const prefix = isSel ? theme.accent(` ${icons.pointer} `) : '   ';
    const swatches = padRight(renderThemeSwatches(t), swW);
    const safeName = sanitizeText(t.name || '');
    const customTag = isCustom ? ` ${theme.accent2('[custom]')}` : '';
    const origTag = isOrig ? theme.muted(` ${g.bullet}`) : '';
    const reservedSuffixW = (isCustom ? 9 : 0) + (isOrig ? 2 : 0);
    const displayName = truncateVisible(safeName, Math.max(4, nameW - 1 - reservedSuffixW));
    const label = (isSel ? c.bold(theme.text(displayName)) : theme.text(displayName)) + customTag + origTag;
    const modeCol =
      t.mode === 'light'
        ? theme.warn('light')
        : t.mode === 'auto'
          ? theme.info('auto')
          : theme.muted('dark');
    const line =
      prefix +
      swatches +
      padRight(label, nameW) +
      padRight(modeCol, modeW) +
      theme.subtle(normalizeAsciiChrome(t.description || '', g.isAscii));
    content.push(isSel ? paintSelectedRow(line, innerW) : truncateVisible(line, innerW));
  }

  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
  const themeFooterCandidates = [
    ` ${theme.keyCap(g.arrowsUD)} ${theme.subtle('live preview')}   ${theme.keyCap('Enter')} ${c.bold(theme.ok('Save Theme'))}   ${theme.keyCap('Esc')} ${theme.subtle('Cancel')}`,
    ` ${theme.keyCap(g.arrowsUD)} ${theme.subtle('preview')}  ${theme.keyCap('Enter')} ${c.bold(theme.ok('Save Theme'))}  ${theme.keyCap('Esc')} ${theme.subtle('Cancel')}`,
    ` ${theme.keyCap('Enter')} ${c.bold(theme.ok('Save Theme'))}  ${theme.keyCap('Esc')} ${theme.subtle('Cancel')}`,
  ];
  const themeFooter =
    themeFooterCandidates.find((cand) => visibleLength(cand) <= innerW) ||
    themeFooterCandidates[themeFooterCandidates.length - 1];
  content.push(truncateVisible(themeFooter, innerW));

  const active = themes[sel];
  const activeName = sanitizeText(active?.name || '');
  const activeTitle = active?.custom === true ? `${activeName} [custom]` : activeName;
  const boxH = Math.min(safeH, content.length + 2);
  return {
    lines: renderBox({
      title: c.bold(theme.accent(`Theme Selector ${g.sep} ${activeTitle}`)),
      rightTitle: theme.muted(`${themes.length > 0 ? sel + 1 : 0}/${themes.length}`),
      width: boxW,
      height: boxH,
      content: content.slice(0, Math.max(1, boxH - 2)),
      focused: true,
      scrollbar: themes.length > maxVisible ? { offset: scrollStart, visible: maxVisible, total: themes.length } : null,
    }),
    scrollStart,
    visibleCount: visible.length,
  };
}

export function buildProcessesModal(state, totalW, totalH, meta = null) {
  const safeW = Math.max(24, Math.floor(Number(totalW) || 80));
  const safeH = Math.max(10, Math.floor(Number(totalH) || 24));
  const boxW = Math.min(safeW, Math.max(Math.min(58, safeW), safeW - 10), 78);
  const innerW = Math.max(16, boxW - 2);
  const isAscii = getIconMode() === 'ascii';
  const proc = state.processInfo || { totalAiRamBytes: 0, wslVm: { running: false, ramBytes: 0 }, activeProcesses: [] };
  const hostTotal = os.totalmem();
  const hostPct = hostTotal > 0 ? ((proc.totalAiRamBytes / hostTotal) * 100).toFixed(1) : '0.0';
  const wslLine = proc.wslVm?.running
    ? theme.warn(`${formatBytes(proc.wslVm.ramBytes)} running`)
    : theme.muted('stopped (0 B)');

  const pidW = innerW >= 62 ? 8 : 6;
  const ramW = innerW >= 62 ? 12 : 10;
  const shareReserve = innerW >= 62 ? 16 : 12;
  const nameW = Math.min(24, Math.max(12, innerW - 2 - pidW - ramW - shareReserve));

  const tight = safeH <= 16;
  const g = getUiGlyphs(isAscii);
  const content = [];
  if (!tight) content.push('');
  const totalRamFormatted =
    proc.totalAiRamBytes > 0
      ? c.bold(theme.info(formatBytes(proc.totalAiRamBytes)))
      : theme.muted(formatBytes(0));
  content.push(
    truncateVisible(
      ` ${theme.muted('Tracked AI RAM:')}  ${totalRamFormatted} ${theme.subtle(`of ${formatBytes(hostTotal)} host (${hostPct}%)`)}`,
      innerW
    )
  );
  content.push(truncateVisible(` ${theme.muted('WSL2 VM (vmmem):')} ${wslLine}`, innerW));
  if (!tight) content.push('');
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
  content.push(
    truncateVisible(
      `  ${padRight(theme.muted('PROCESS'), nameW)}${padRight(theme.muted('PROCS'), pidW)}${padRight(theme.muted('RAM'), ramW)}${theme.muted('SHARE')}`,
      innerW
    )
  );
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));

  const procs = Array.isArray(proc.activeProcesses) ? proc.activeProcesses : [];
  const muxPanes = Array.isArray(state?.muxPanes) ? state.muxPanes : [];
  const footerRows = tight ? 2 : 4; // [blank] + rule + footer + [blank]
  const paneSectionMaxRows = muxPanes.length > 0 ? Math.min(muxPanes.length, tight ? 2 : 4) : 0;
  const paneChromeRows = muxPanes.length > 0 ? (tight ? 2 : 3) + paneSectionMaxRows : 0;
  const availRows = Math.max(1, safeH - 2 - content.length - footerRows - paneChromeRows);
  const maxRows = procs.length > 0 ? Math.min(procs.length, availRows) : 1;
  const maxScroll = Math.max(0, procs.length - maxRows);
  const scrollOff = Math.max(0, Math.min(Math.floor(Number(state?.psScroll) || 0), maxScroll));

  if (meta && typeof meta === 'object') {
    meta.maxScroll = maxScroll;
    meta.visibleRows = maxRows;
    meta.muxPaneCount = muxPanes.length;
  }

  if (procs.length === 0) {
    content.push(truncateVisible(`  ${theme.muted('No tracked AI harnesses or companion apps currently running.')}`, innerW));
  } else {
    const barW = Math.max(4, Math.min(18, innerW - 2 - nameW - pidW - ramW - 7));
    const maxRam = Math.max(1, procs[0].ramBytes);
    const fillChar = g.barFill;
    const emptyChar = g.barEmpty;
    for (const p of procs.slice(scrollOff, scrollOff + maxRows)) {
      const pct = hostTotal > 0 ? `${((p.ramBytes / hostTotal) * 100).toFixed(1)}%` : '';
      const filled = p.ramBytes > 0 ? Math.max(1, Math.round((p.ramBytes / maxRam) * barW)) : 0;
      const bar =
        (filled > 0 ? theme.accent(fillChar.repeat(filled)) : '') +
        theme.border(emptyChar.repeat(Math.max(0, barW - filled)));
      const pName = padRight(truncateVisible(theme.text(sanitizeText(p.name)), Math.max(4, nameW - 1)), nameW);
      const ramCell =
        p.ramBytes > 0 ? theme.ok(formatBytes(p.ramBytes)) : theme.muted(formatBytes(0));
      content.push(
        truncateVisible(
          `  ${pName}${padRight(theme.subtle(String(p.pidCount)), pidW)}${padRight(ramCell, ramW)}${bar} ${theme.muted(pct)}`,
          innerW
        )
      );
    }
  }

  if (muxPanes.length > 0) {
    const selPaneIdx = Math.max(0, Math.min(Math.floor(Number(state?.psSelectedPane) || 0), muxPanes.length - 1));
    const paneWindowStart = Math.max(0, Math.min(selPaneIdx - Math.floor(paneSectionMaxRows / 2), muxPanes.length - paneSectionMaxRows));
    const visiblePanes = muxPanes.slice(paneWindowStart, paneWindowStart + paneSectionMaxRows);
    if (!tight) content.push('');
    content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
    content.push(
      truncateVisible(
        ` ${c.bold(theme.accent2('Live Agent Panes'))} ${theme.muted(`(${muxPanes.length} matched)`)}`,
        innerW
      )
    );
    const selGlyph = isAscii ? '>' : '▸';
    for (let i = 0; i < visiblePanes.length; i++) {
      const pane = visiblePanes[i];
      const absIdx = paneWindowStart + i;
      const isSel = absIdx === selPaneIdx;
      const pointer = isSel ? c.bold(theme.accent(selGlyph)) : ' ';
      const backendTag = `[${sanitizeText(pane.backend || 'mux')}]`;
      const paneLabel = sanitizeText(pane.label || pane.paneId || '');
      const cmdLabel = sanitizeText(pane.harnessId || pane.processName || pane.command || '');
      const pidPart = pane.pid ? ` pid ${pane.pid}` : '';
      const rowText = ` ${pointer} ${isSel ? c.bold(theme.accent2(backendTag)) : theme.accent2(backendTag)} ${isSel ? c.bold(theme.text(paneLabel)) : theme.text(paneLabel)}${cmdLabel ? ` ${theme.subtle(cmdLabel)}` : ''}${pidPart ? theme.muted(pidPart) : ''}`;
      content.push(truncateVisible(rowText, innerW));
    }
  }

  if (!tight) content.push('');
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
  const hasWslStop = Boolean(IS_WIN && proc.wslVm?.running);
  const hasMuxPanes = muxPanes.length > 0;
  const scrollArrows = isAscii ? '^v' : '↑↓';
  const scrollPart = maxScroll > 0 ? `${theme.keyCap(scrollArrows)} ${theme.subtle('scroll')}  ` : '';
  const paneActionsFull = hasMuxPanes
    ? `${theme.keyCap('f')} ${theme.accent2('jump')}  ${theme.keyCap('p')} ${theme.accent2('peek')}  `
    : '';
  const paneActionsShort = hasMuxPanes
    ? `${theme.keyCap('f')} ${theme.accent2('jump')} ${theme.keyCap('p')} ${theme.accent2('peek')} `
    : '';
  const footerCandidates = [
    ` ${scrollPart}${paneActionsFull}${theme.keyCap('r')} ${theme.text('refresh')}   ${theme.keyCap('s')} ${theme.subtle('sort Installed by RAM')}${hasWslStop ? `   ${theme.keyCap('S')} ${theme.warn('stop WSL2')}` : ''}   ${theme.keyCap('Esc')} ${theme.subtle('close')}`,
    ` ${scrollPart}${paneActionsShort}${theme.keyCap('r')} ${theme.text('refresh')}  ${theme.keyCap('s')} ${theme.subtle('sort RAM')}${hasWslStop ? `  ${theme.keyCap('S')} ${theme.warn('stop WSL')}` : ''}  ${theme.keyCap('Esc')} ${theme.subtle('close')}`,
    ` ${maxScroll > 0 ? `${theme.keyCap(scrollArrows)} ` : ''}${paneActionsShort}${theme.keyCap('r')} ${theme.text('ref')}  ${theme.keyCap('s')} ${theme.subtle('RAM')}${hasWslStop ? `  ${theme.keyCap('S')} ${theme.warn('WSL')}` : ''}  ${theme.keyCap('Esc')} ${theme.subtle('close')}`,
    ` ${paneActionsShort}${theme.keyCap('r')} ${theme.text('refresh')}  ${theme.keyCap('s')} ${theme.subtle('RAM')}  ${theme.keyCap('Esc')} ${theme.subtle('close')}`,
  ];
  const footerLine =
    footerCandidates.find((cand) => visibleLength(cand) <= innerW) ||
    footerCandidates[footerCandidates.length - 1];
  content.push(truncateVisible(footerLine, innerW));
  if (!tight) content.push('');

  const boxH = Math.min(safeH, content.length + 2);
  const rightTitle =
    maxScroll > 0
      ? theme.muted(`${scrollOff + 1}-${Math.min(procs.length, scrollOff + maxRows)}/${procs.length} active`)
      : theme.muted(`${procs.length} active`);
  return renderBox({
    title: c.bold(theme.info('Live AI Processes & RAM')),
    rightTitle: isAscii ? rightTitle.replaceAll('·', '|') : rightTitle,
    width: boxW,
    height: boxH,
    content: content.slice(0, Math.max(1, boxH - 2)),
    focused: true,
    scrollbar: maxScroll > 0 ? { offset: scrollOff, visible: maxRows, total: procs.length } : null,
  });
}

const TEXT_CALLOUT_RULES = [
  { color: 'warn', re: /^(?:⚠|!\s|(?:>\s*)?\[!(?:WARNING|CAUTION|IMPORTANT)\]|(?:warn|warning|caution|deprecated)\s*:)/i },
  { color: 'err', re: /^(?:✗|✖|(?:error|failed|failure|danger)\s*:)/i },
  { color: 'ok', re: /^(?:✓|✔|OK\s|(?:success|passed)\s*:)/ },
  { color: 'info', re: /^(?:ℹ|(?:>\s*)?\[!(?:NOTE|TIP)\]|(?:note|tip|hint|info)\s*:)/i },
];
const TEXT_KEY_VALUE_RE = /^([A-Za-z][\w.\-/]*(?: [\w.\-/]+){0,2}):(?=\s|$)/;

function styleKeyValuePieces(pieces, keyColor) {
  const m = TEXT_KEY_VALUE_RE.exec(pieces[0] || '');
  if (!m) return pieces.map((p) => theme.text(p));
  const rest = pieces[0].slice(m[0].length);
  return [
    keyColor(m[1]) + theme.muted(':') + (rest ? theme.text(rest) : ''),
    ...pieces.slice(1).map((p) => theme.text(p)),
  ];
}

/**
 * Wrap + style text-modal lines (#258): Markdown headings, YAML frontmatter keys, `key: value`
 * metadata headers, rules, and status/warning callouts. All styling goes through `theme`/`c`,
 * so `NO_COLOR` output is the plain wrapped text.
 */
export function styleTextModalLines(rawLines, width) {
  const out = [];
  const list = Array.isArray(rawLines) ? rawLines : [];
  let inFrontmatter = false;
  let inFence = false;
  // Frontmatter may open only at the top, or right after a rule (banner + rule, then the file body).
  let lastNonBlank = null;
  let frontmatterSeen = false;
  const closesFrontmatter = (from) => {
    for (let j = from; j < list.length; j++) {
      const t = String(list[j] ?? '').trim();
      if (!t) return false;
      if (t === '---' || t === '...') return j > from;
    }
    return false;
  };
  for (let i = 0; i < list.length; i++) {
    const raw = list[i];
    if (!raw) {
      out.push('');
      continue;
    }
    const pieces = wrapText(raw, width);
    const plain = String(raw).trim();
    const before = lastNonBlank;
    lastNonBlank = 'other';
    const all = (fn) => {
      for (const p of pieces) out.push(fn(p));
    };
    if (/^(?:```|~~~)/.test(plain)) {
      inFence = !inFence;
      all(theme.muted);
    } else if (inFence) {
      all(theme.text);
    } else if (inFrontmatter) {
      if (plain === '---' || plain === '...') {
        inFrontmatter = false;
        all(theme.muted);
      } else {
        for (const p of styleKeyValuePieces(pieces, theme.accent2)) out.push(p);
      }
    } else if (
      plain === '---' &&
      !frontmatterSeen &&
      (before === null || before === 'rule') &&
      TEXT_KEY_VALUE_RE.test(String(list[i + 1] ?? '').trim()) &&
      closesFrontmatter(i + 1)
    ) {
      inFrontmatter = true;
      frontmatterSeen = true;
      all(theme.muted);
    } else if (/^([─━═=\-_*])\1{2,}$/.test(plain)) {
      lastNonBlank = 'rule';
      all(theme.border);
    } else if (/^#{1,6}\s+\S/.test(plain)) {
      all((p) => c.bold(theme.accent(p)));
    } else {
      const callout = TEXT_CALLOUT_RULES.find((r) => r.re.test(plain));
      if (callout) all(theme[callout.color]);
      else for (const p of styleKeyValuePieces(pieces, theme.info)) out.push(p);
    }
  }
  return out;
}

export function renderTextModal(tm, totalW, totalH, opts = null) {
  const innerH = Math.max(4, totalH - 4);
  const innerW = Math.max(20, totalW - 2);
  const g = getUiGlyphs();
  const wrapped = styleTextModalLines(tm.lines || [], innerW - 3);
  const maxOff = Math.max(0, wrapped.length - innerH);
  const off = Math.max(0, Math.min(tm.scrollOffset || 0, maxOff));
  if (opts?.meta && typeof opts.meta === 'object') {
    opts.meta.maxScroll = maxOff;
  }
  const slice = wrapped.slice(off, off + innerH);

  const content = slice.map((l) => ' ' + l);
  while (content.length < innerH) content.push('');
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
  const showDoctorAction = Boolean(opts?.showDoctorAction ?? tm?.showDoctorAction);
  const docHint = showDoctorAction ? `  ${theme.keyCap('d')} ${theme.warn('doctor')}` : '';
  const openHintFull = tm.url ? `  ${theme.keyCap('o')} ${theme.accent2('open in browser')}` : '';
  const openHintShort = tm.url ? `  ${theme.keyCap('o')} ${theme.accent2('open')}` : '';
  const textFooterCandidates = [
    ` ${theme.keyCap(g.arrowsUD)} / ${theme.keyCap('PgUp/Dn')} ${theme.subtle('scroll')}${docHint}  ${theme.keyCap('c')} ${theme.subtle('copy')}  ${theme.keyCap('a')} ${theme.accent2('ask agent')}  ${theme.keyCap('B')} ${theme.subtle('bug')}${openHintFull}  ${theme.keyCap('Esc')} ${theme.text('close')}`,
    ` ${theme.keyCap(g.arrowsUD)} ${theme.subtle('scroll')}${docHint}  ${theme.keyCap('c')} ${theme.subtle('copy')}  ${theme.keyCap('a')} ${theme.accent2('agent')}  ${theme.keyCap('B')} ${theme.subtle('bug')}${openHintFull}  ${theme.keyCap('Esc')} ${theme.text('close')}`,
    ` ${theme.keyCap('c')} ${theme.subtle('copy')}  ${theme.keyCap('a')} ${theme.accent2('agent')}${openHintFull}  ${theme.keyCap('Esc')} ${theme.text('close')}`,
    ` ${theme.keyCap('c')} ${theme.subtle('copy')}  ${theme.keyCap('a')} ${theme.accent2('agent')}  ${theme.keyCap('B')} ${theme.subtle('bug')}${openHintShort}  ${theme.keyCap('Esc')} ${theme.text('close')}`,
    ` ${theme.keyCap('c')} ${theme.subtle('copy')}  ${theme.keyCap('Esc')} ${theme.text('close')}`,
  ];
  const textFooter =
    textFooterCandidates.find((cand) => visibleLength(cand) <= innerW) ||
    textFooterCandidates[textFooterCandidates.length - 1];
  content.push(truncateVisible(textFooter, innerW));

  const scrollPos = `${off + 1}/${Math.max(1, wrapped.length)}`;
  const safeSub = tm.subtitle ? normalizeAsciiChrome(tm.subtitle, g.isAscii) : '';
  const rightTitleText = safeSub ? `${safeSub} ${g.sep} ${scrollPos}` : scrollPos;

  return renderBox({
    title: c.bold(theme.accent(normalizeAsciiChrome(tm.title, g.isAscii))),
    rightTitle: theme.muted(rightTitleText),
    width: totalW,
    height: totalH,
    content,
    focused: true,
    scrollbar: { offset: off, visible: innerH, total: wrapped.length },
  });
}

/** Zero counters recede in `theme.muted`; non-zero counts get bold semantic color (#258). */
function diffCounter(sign, value, color) {
  const n = Number(value) || 0;
  return n > 0 ? c.bold(color(`${sign}${n}`)) : theme.muted(`${sign}0`);
}

function collectDiffHunkLines(renderedLines, effectiveMode) {
  const hunkLines = [];
  let inChange = false;
  for (let i = 2; i < renderedLines.length; i++) {
    const plain = stripAnsi(renderedLines[i]);
    if (plain.trimStart().startsWith('@@ ')) {
      hunkLines.push(i);
      inChange = true;
      continue;
    }
    const isChangedRow =
      effectiveMode === 'side-by-side'
        ? /^\s*(?:\d+|\s+)\s+[-+~]\s/.test(plain) || /\s[|│]\s+(?:\d+|\s+)\s+[-+~]\s/.test(plain)
        : plain.startsWith('+') || plain.startsWith('-');
    if (isChangedRow) {
      if (!inChange) {
        hunkLines.push(i);
        inChange = true;
      }
    } else {
      inChange = false;
    }
  }
  return hunkLines;
}

/**
 * Interactive Side-by-Side / Unified Diff Viewer modal for multi-copy skills, rules, and hooks (#84).
 * Uses 2-column side-by-side layout when viewport width >= 100 (unless toggled to unified),
 * and automatically falls back to unified diff on narrower terminals.
 */
export function renderDiffModal(dm, totalW, totalH, opts = null) {
  const safeW = Math.max(36, Math.floor(Number(totalW) || 80));
  const safeH = Math.max(10, Math.floor(Number(totalH) || 20));
  const innerW = Math.max(20, safeW - 2);
  const bodyW = Math.max(18, innerW - 2);
  const ascii = getIconMode() === 'ascii';
  const g = getUiGlyphs(ascii);

  const pairs = Array.isArray(dm?.pairs) ? dm.pairs : [];
  const pairIdx = pairs.length > 0 ? Math.max(0, Math.min(dm?.pairIndex || 0, pairs.length - 1)) : 0;
  const activePair = pairs[pairIdx] || null;
  const leftLabel = activePair?.leftLabel || dm?.leftLabel || 'Left';
  const rightLabel = activePair?.rightLabel || dm?.rightLabel || 'Right';
  const diffResult = dm?.diffResult || {
    identical: true,
    truncated: false,
    stats: { added: 0, removed: 0, modified: 0, unchanged: 0 },
    ops: [],
    hunks: [],
  };
  const changesOnly = dm?.changesOnly !== false;
  const canSideBySide = bodyW >= 100;
  const effectiveMode = canSideBySide && dm?.mode !== 'unified' ? 'side-by-side' : 'unified';

  // Identical-file callout (#258): surface symlink targets when a copy resolves elsewhere.
  const symlinkTargets = [];
  for (const side of ['left', 'right']) {
    const shown = activePair?.[`${side}Path`];
    // Only an explicit target counts: the caller sets it after lstat shows a real symlink.
    const target = activePair?.[`${side}SymlinkTarget`];
    if (typeof target === 'string' && target && target !== shown) {
      symlinkTargets.push({ label: side === 'left' ? leftLabel : rightLabel, target });
    }
  }
  const calloutOpts = { identicalCallout: true, inlineHighlight: true, symlinkTargets };

  const renderedDiff =
    effectiveMode === 'side-by-side'
      ? renderSideBySideDiff(diffResult, { width: bodyW, leftLabel, rightLabel, changesOnly, ascii, ...calloutOpts })
      : renderUnifiedDiff(diffResult, { width: bodyW, leftLabel, rightLabel, changesOnly, ascii, ...calloutOpts });

  const allBodyLines = [];
  if (diffResult.differsOnlyInRedacted) {
    allBodyLines.push(
      truncateVisible(theme.warn('Files differ only in redacted credentials/tokens (values hidden).'), bodyW)
    );
  }
  if (dm?.companionSummary) {
    allBodyLines.push(truncateVisible(theme.warn(`Companion files: ${sanitizeText(dm.companionSummary)}`), bodyW));
  }
  if (diffResult.leftOk === false || diffResult.rightOk === false) {
    const errParts = [];
    if (diffResult.leftOk === false) errParts.push(`Left read error: ${sanitizeText(diffResult.leftError || 'failed')}`);
    if (diffResult.rightOk === false) errParts.push(`Right read error: ${sanitizeText(diffResult.rightError || 'failed')}`);
    allBodyLines.push(truncateVisible(theme.err(errParts.join(` ${g.sep} `)), bodyW));
  }
  const prefixCount = allBodyLines.length;
  for (const line of renderedDiff) allBodyLines.push(line);

  const rawHunkIndices = collectDiffHunkLines(renderedDiff, effectiveMode).map((i) => i + prefixCount);

  const rawBanner =
    typeof dm?.banner === 'string' && dm.banner.trim()
      ? sanitizeText(dm.banner.trim()).replace(/^[⚠!]\s*/, '')
      : '';
  const bannerText = rawBanner ? `${ascii ? '!' : '⚠'} ${rawBanner}` : '';
  const showBanner = Boolean(bannerText) && safeH >= 11;

  const innerH = Math.max(6, safeH - 2);
  const bodyCap = Math.max(2, innerH - (showBanner ? 5 : 4));
  const maxOff = Math.max(0, allBodyLines.length - bodyCap);
  const off = Math.max(0, Math.min(dm?.scrollOffset || 0, maxOff));

  if (opts?.meta && typeof opts.meta === 'object') {
    opts.meta.maxScroll = maxOff;
    opts.meta.hunkLineIndices = rawHunkIndices;
    opts.meta.effectiveMode = effectiveMode;
    opts.meta.totalLines = allBodyLines.length;
  }

  const st = diffResult.stats || { added: 0, removed: 0, modified: 0, unchanged: 0 };
  const statsParts = [
    diffCounter('+', st.added, theme.ok),
    diffCounter('-', st.removed, theme.err),
    diffCounter('~', st.modified, theme.warn),
    theme.subtle(effectiveMode === 'side-by-side' ? 'Side-by-Side' : canSideBySide ? 'Unified' : 'Unified (narrow)'),
    theme.accent2(changesOnly ? `Changes ${g.plusMinus}3` : 'Full file'),
  ];
  if (pairs.length > 1) {
    statsParts.push(theme.info(`Pair ${pairIdx + 1}/${pairs.length}`));
  }
  if (diffResult.truncated) {
    statsParts.push(theme.warn('truncated'));
  }
  const headerBar = truncateVisible(' ' + statsParts.join(theme.muted(` ${g.sep} `)), innerW);

  const content = [headerBar];
  if (showBanner) {
    content.push(truncateVisible(' ' + theme.warn(c.bold(bannerText)), innerW));
  }
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
  const headerChromeCount = content.length;
  const slice = allBodyLines.slice(off, off + bodyCap);
  for (const l of slice) content.push(' ' + l);
  while (content.length < headerChromeCount + bodyCap) content.push('');
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));

  const showDoctorAction = Boolean(dm?.showDoctorAction);
  const scrollKeys = ascii ? '^v' : '↑↓';
  const pairHint = pairs.length > 1 ? `  ${theme.keyCap('[/]')} ${theme.subtle('pair')}` : '';
  const modeHint = canSideBySide
    ? `  ${theme.keyCap('s')} ${theme.subtle(effectiveMode === 'side-by-side' ? 'unified' : 'side-by-side')}`
    : '';
  const docHint = showDoctorAction ? `  ${theme.keyCap('d')} ${theme.warn('doctor')}` : '';
  const footerCandidates = [
    ` ${theme.keyCap(scrollKeys)} ${theme.subtle('scroll')}  ${theme.keyCap('n/N')} ${theme.subtle('hunk')}  ${theme.keyCap('f')} ${theme.subtle(changesOnly ? 'full' : 'changes')}${modeHint}${pairHint}${docHint}  ${theme.keyCap('c')} ${theme.subtle('copy')}  ${theme.keyCap('B')} ${theme.subtle('bug')}  ${theme.keyCap('Esc')} ${theme.text('close')}`,
    ` ${theme.keyCap(scrollKeys)} ${theme.subtle('scroll')}  ${theme.keyCap('n/N')} ${theme.subtle('hunk')}  ${theme.keyCap('f')} ${theme.subtle('full/diff')}${pairHint}${docHint}  ${theme.keyCap('c')} ${theme.subtle('copy')}  ${theme.keyCap('B')} ${theme.subtle('bug')}  ${theme.keyCap('Esc')} ${theme.text('close')}`,
    ` ${theme.keyCap('n/N')} ${theme.subtle('hunk')}  ${theme.keyCap('f')} ${theme.subtle('mode')}${docHint}  ${theme.keyCap('c')} ${theme.subtle('copy')}  ${theme.keyCap('B')} ${theme.subtle('bug')}  ${theme.keyCap('Esc')} ${theme.text('close')}`,
    ...(showDoctorAction
      ? [` ${theme.keyCap('d')} ${theme.warn('doctor')}  ${theme.keyCap('c')} ${theme.subtle('copy')}  ${theme.keyCap('Esc')} ${theme.text('close')}`]
      : [` ${theme.keyCap('n/N')} ${theme.subtle('hunk')}  ${theme.keyCap('c')} ${theme.subtle('copy')}  ${theme.keyCap('Esc')} ${theme.text('close')}`]),
  ];
  const footerLine =
    footerCandidates.find((cand) => visibleLength(cand) <= innerW) ||
    footerCandidates[footerCandidates.length - 1];
  content.push(truncateVisible(footerLine, innerW));

  const scrollPos = `${off + 1}/${Math.max(1, allBodyLines.length)}`;
  const safeSub = dm?.subtitle ? normalizeAsciiChrome(dm.subtitle, ascii) : '';
  const rightTitleText = safeSub ? `${safeSub} ${g.sep} ${scrollPos}` : scrollPos;

  return renderBox({
    title: c.bold(theme.accent(normalizeAsciiChrome(dm?.title || 'Diff Viewer', ascii))),
    rightTitle: theme.muted(rightTitleText),
    width: safeW,
    height: safeH,
    content,
    focused: true,
    scrollbar: { offset: off, visible: bodyCap, total: allBodyLines.length },
  });
}

function clipPlainForMode(str, maxWidth, isAscii) {
  if (maxWidth <= 0) return '';
  if (visibleLength(str) <= maxWidth) return str;
  const clipped = truncateVisible(str, maxWidth);
  return isAscii ? clipped.replaceAll('…', '.') : clipped;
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

/**
 * Inline a single-row toast banner into the bottom border row of `bodyLines`, right-aligned and
 * inside the rightmost pane, so it never covers content rows or breaks pane borders (#371, #507).
 * Guarantees `visibleLength(row) === width` for every output row and zero ANSI color leaks under `NO_COLOR`.
 */
export function compositeToastPill(bodyLines, toast, width, height) {
  const W = Math.floor(Number(width) || 0);
  const H = Math.floor(Number(height) || 0);
  if (!toast?.text || !Array.isArray(bodyLines) || W < 60 || H < 8) {
    return bodyLines;
  }

  const plainMsg = sanitizeText(toast.text).replace(/\r?\n/g, ' ').trim();
  if (!plainMsg) return bodyLines;

  const isAscii = getIconMode() === 'ascii';
  const colorOn = isColorEnabled();
  const level = toast.level || 'info';
  const badge =
    level === 'error'
      ? theme.err(c.bold(icons.error))
      : level === 'warn'
        ? theme.warn(c.bold(icons.warn))
        : level === 'ok'
          ? theme.ok(icons.check)
          : theme.info(isAscii ? '*' : '·');
  const msgStyle = level === 'error' ? theme.err : level === 'warn' ? theme.warn : theme.text;

  // Stay inside the rightmost pane's bottom border so its left corner survives.
  const border = stripAnsi(bodyLines[H - 1] ?? '').trimEnd();
  const opener = { '╯': '╰', '┛': '┗', '+': '+' }[border.at(-1)];
  const paneCol = opener ? border.lastIndexOf(opener, border.length - 2) : -1;
  const budget = Math.max(4, Math.min(W - 10, paneCol >= 0 ? W - 8 - paneCol : W));
  // Include the [N] hint when it fits without clipping the message.
  const showHint = visibleLength(plainMsg) + 4 <= budget;
  const clippedMsg = clipPlainForMode(plainMsg, budget, isAscii);
  const banner = ` ${badge} ${msgStyle(clippedMsg)}${showHint ? ` ${theme.muted('[N]')}` : ''} `;
  const bannerW = visibleLength(banner);
  const bannerCol = Math.max(0, W - bannerW - 2);
  const bannerEnd = bannerCol + bannerW;
  const rst = colorOn ? '\x1b[0m' : '';
  const outRows = [];
  for (let r = 0; r < H; r++) {
    const row = bodyLines[r] ?? '';
    if (r !== H - 1) {
      outRows.push(
        visibleLength(row) === W && (colorOn || !/\x1b\[/.test(row))
          ? row
          : sliceVisible(row, 0, W, { pad: true, plain: !colorOn })
      );
      continue;
    }
    const left = bannerCol > 0 ? sliceVisible(row, 0, bannerCol, { pad: true, plain: !colorOn }) : '';
    const right = bannerEnd < W ? sliceVisible(row, bannerEnd, W, { pad: true, plain: !colorOn }) : '';
    outRows.push(left + rst + banner + rst + right);
  }
  return outRows;
}

function formatSavedActivityTimestamp(iso) {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '--.-- --:--';
  const p2 = (n) => String(n).padStart(2, '0');
  return `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

/**
 * Render a centered scrollable Activity & Notices popup showing recent session toasts (newest first),
 * followed by persisted activity history (`nm.persisted`, from `hm log`) when available.
 */
export function buildNoticesModal(nm, history, totalW, totalH, meta = null) {
  const safeW = Math.max(24, Math.floor(Number(totalW) || 80));
  const safeH = Math.max(6, Math.floor(Number(totalH) || 24));
  const maxW = Math.min(safeW, Math.max(Math.min(44, safeW), Math.min(safeW - 6, 86)));
  const maxH = Math.min(safeH, Math.max(Math.min(8, safeH), Math.min(safeH - 2, 24)));
  const innerW = Math.max(16, maxW - 2);
  const isAscii = getIconMode() === 'ascii';

  const items = Array.isArray(history) ? history : [];
  const rows = [];
  const prefixW = 19; // ' ' + HH:MM:SS (8) + '  ' (2) + badge (7) + ' ' (1)
  const msgW = Math.max(10, innerW - prefixW - 1);

  for (const entry of items) {
    if (!entry) continue;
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
    const indent = ' '.repeat(Math.min(prefixW, Math.max(4, innerW - 10)));

    for (let i = 0; i < wrapped.length; i++) {
      if (i === 0) {
        const line = ` ${theme.muted(tsStr)}  ${padRight(badge, 7)} ${msgStyle(wrapped[i])}`;
        rows.push(truncateVisible(line, innerW));
      } else {
        const contStyle = level === 'error' || level === 'warn' ? msgStyle : theme.subtle;
        rows.push(truncateVisible(`${indent}${contStyle(wrapped[i])}`, innerW));
      }
    }
  }

  // Persisted, secret-redacted history from <configDir>/activity.jsonl (`hm log`), newest first (#255).
  const persisted = Array.isArray(nm?.persisted) ? nm.persisted.filter((e) => e && typeof e === 'object') : [];
  if (persisted.length > 0) {
    const sep = isAscii ? ' | ' : ' · ';
    const savedPrefixW = 22; // ' ' + MM-DD HH:MM (11) + '  ' (2) + badge (7) + ' ' (1)
    const savedMsgW = Math.max(10, innerW - savedPrefixW - 1);
    const savedIndent = ' '.repeat(Math.min(savedPrefixW, Math.max(4, innerW - 10)));
    if (rows.length > 0) rows.push('');
    rows.push(truncateVisible(` ${c.bold(theme.accent2('Saved history'))} ${theme.muted(`(hm log${sep}${persisted.length} newest)`)}`, innerW));
    for (const entry of persisted) {
      const outcome = entry.outcome || 'ok';
      const badge =
        outcome === 'failed'
          ? theme.err(c.bold(`${icons.error} fail`))
          : outcome === 'cancelled'
            ? theme.warn(c.bold(`${icons.warn} stop`))
            : outcome === 'dry-run'
              ? theme.info(`${isAscii ? '*' : '·'} dry`)
              : theme.ok(`${icons.check} ok`);
      const msgStyle = outcome === 'failed' ? theme.err : outcome === 'cancelled' ? theme.warn : theme.text;
      const targets = Array.isArray(entry.targets) && entry.targets.length > 0 ? ` ${entry.targets.join(', ')}` : '';
      const rawMsg = `${entry.source || 'cli'}${sep}${entry.action || 'action'}${targets}${sep}${entry.summary || ''}${entry.error ? `${sep}${entry.error}` : ''}`;
      const safeMsg = sanitizeText(rawMsg).replace(/\r?\n/g, ' ').trim();
      const wrapped = wrapText(safeMsg, savedMsgW);
      for (let i = 0; i < wrapped.length; i++) {
        if (i === 0) {
          const line = ` ${theme.muted(formatSavedActivityTimestamp(entry.timestamp))}  ${padRight(badge, 7)} ${msgStyle(wrapped[i])}`;
          rows.push(truncateVisible(line, innerW));
        } else {
          rows.push(truncateVisible(`${savedIndent}${theme.subtle(wrapped[i])}`, innerW));
        }
      }
    }
  }

  const desiredH = rows.length === 0 ? Math.min(maxH, 9) : Math.min(maxH, Math.max(9, rows.length + 4));
  const boxH = Math.min(safeH, Math.max(6, desiredH));
  const innerH = Math.max(4, boxH - 2);
  const listH = Math.max(1, innerH - 2);

  const maxOff = Math.max(0, rows.length - listH);
  const off = Math.max(0, Math.min(Math.floor(Number(nm?.scrollOffset) || 0), maxOff));
  if (meta && typeof meta === 'object') {
    meta.maxScroll = maxOff;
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
    const visible = rows.slice(off, off + listH);
    for (const r of visible) content.push(r);
    while (content.length < listH) content.push('');
  }

  const g = getUiGlyphs(isAscii);
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
  const noticeFooterCandidates = [
    ` ${theme.keyCap(g.arrowsUD)} ${theme.subtle('scroll')}  ` +
      `${theme.keyCap('c')} ${theme.subtle('copy')}  ` +
      `${theme.keyCap('B')} ${theme.accent2('bug')}  ` +
      `${theme.keyCap('X')} ${theme.subtle('clear log')}  ` +
      `${theme.keyCap('Esc')}/${theme.keyCap('N')} ${theme.text('close')}`,
    ` ${theme.keyCap(g.arrowsUD)} ${theme.subtle('scroll')}  ` +
      `${theme.keyCap('c')} ${theme.subtle('copy')}  ` +
      `${theme.keyCap('B')} ${theme.accent2('bug')}  ` +
      `${theme.keyCap('X')} ${theme.subtle('clear log')}  ` +
      `${theme.keyCap('Esc')} ${theme.text('close')}`,
    ` ${theme.keyCap('c')} ${theme.subtle('copy')}  ` +
      `${theme.keyCap('B')} ${theme.accent2('bug')}  ` +
      `${theme.keyCap('X')} ${theme.subtle('clear log')}  ` +
      `${theme.keyCap('Esc')} ${theme.text('close')}`,
    ` ${theme.keyCap('c')} ${theme.subtle('copy')}  ` +
      `${theme.keyCap('X')} ${theme.subtle('clear log')}  ` +
      `${theme.keyCap('Esc')} ${theme.text('close')}`,
  ];
  const noticeFooter =
    noticeFooterCandidates.find((cand) => visibleLength(cand) <= innerW) ||
    noticeFooterCandidates[noticeFooterCandidates.length - 1];
  content.push(truncateVisible(noticeFooter, innerW));

  const sepDot = isAscii ? ' | ' : ' · ';
  const countLabel =
    `${items.length} ${items.length === 1 ? 'notice' : 'notices'}` +
    (persisted.length > 0 ? `${sepDot}${persisted.length} saved` : '');
  const rightTitle =
    maxOff > 0
      ? theme.muted(`${countLabel}${sepDot}${off + 1}-${Math.min(rows.length, off + listH)}/${rows.length}`)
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

const ASCII_SPINNER_FRAMES = ['-', '\\', '|', '/'];
const NO_OUTPUT_NOTE = '(no output emitted by command)';
const MODAL_VERSION_SENTINELS = new Set(['unknown', 'timeout', 'n/a', 'none', 'error', 'null', 'undefined']);

export function normalizeModalVersion(version) {
  const raw = sanitizeText(String(version ?? '')).trim();
  if (!raw || raw === '—' || raw === '-' || raw === '?') return null;
  if (MODAL_VERSION_SENTINELS.has(raw.toLowerCase())) return null;
  return raw.replace(/^v(?=\d)/i, '');
}

function formatDisplayModalVersion(version) {
  const norm = normalizeModalVersion(version);
  if (!norm) return null;
  return /^\d/.test(norm) ? `v${norm}` : norm;
}

export function formatVersionDelta(beforeVersion, afterVersion) {
  const before = normalizeModalVersion(beforeVersion);
  const after = normalizeModalVersion(afterVersion);
  if (before && after) {
    const afterDisp = formatDisplayModalVersion(after);
    if (before === after) return `already at ${afterDisp}`;
    return `${formatDisplayModalVersion(before)} -> ${afterDisp}`;
  }
  if (!before && after) {
    return `installed ${formatDisplayModalVersion(after)}`;
  }
  return '';
}

function formatLogModalElapsed(m) {
  if (Number.isFinite(m?.elapsedMs) && m.elapsedMs >= 0) {
    return (m.elapsedMs / 1000).toFixed(1);
  }
  if (m?.finalElapsed !== null && m?.finalElapsed !== undefined && String(m.finalElapsed).trim() !== '') {
    return sanitizeText(String(m.finalElapsed).trim());
  }
  const started = Number(m?.startedAt);
  if (Number.isFinite(started) && started > 0) {
    return Math.max(0, (Date.now() - started) / 1000).toFixed(1);
  }
  return '0.0';
}

function clipRenderedLineForMode(str, maxWidth, isAscii) {
  if (maxWidth <= 0) return '';
  if (visibleLength(str) <= maxWidth) return str;
  const clipped = truncateVisible(str, maxWidth);
  return isAscii ? clipped.replaceAll('…', '.') : clipped;
}

/**
 * Append or replace a single streaming line in a Log Modal buffer.
 * Tracks per-stream (`stdout` vs `stderr`) live replaceable line indices so interleaved
 * stderr progress never overwrites stdout output, prevents empty/whitespace overwrites
 * of visible text, and collapses excessive consecutive blank lines.
 */
export function appendLogModalLine(modal, line, isErr = false, meta = {}) {
  if (!modal) return;
  if (!Array.isArray(modal.lines)) modal.lines = [];
  if (!modal._streamLiveIdx || typeof modal._streamLiveIdx !== 'object') {
    modal._streamLiveIdx = { stdout: -1, stderr: -1 };
  }
  const liveMap = modal._streamLiveIdx;
  const raw = String(line ?? '');
  const streamKey =
    meta?.stream === 'meta'
      ? 'meta'
      : meta?.stream === 'stderr'
        ? 'stderr'
        : meta?.stream === 'stdout'
          ? 'stdout'
          : isErr
            ? 'stderr'
            : 'stdout';

  if (!meta?.replace && (raw.includes('\n') || raw.includes('\r'))) {
    const parts = raw.split(/\r?\n|\r/);
    for (let i = 0; i < parts.length; i++) {
      const isLast = i === parts.length - 1;
      appendLogModalLine(modal, parts[i], isErr, {
        ...meta,
        replace: false,
        final: isLast ? meta?.final : true,
      });
    }
    return;
  }

  const clean = sanitizeText(raw);
  const hasVisible = clean.trim().length > 0;
  const isWarnStderr = isErr && /^(?:npm\s+warn|warn(?:ing)?[:\s])/i.test(clean.trim());
  const styled = isWarnStderr ? theme.warn(clean) : isErr ? theme.err(clean) : theme.text(clean);
  modal.lastOutputAt = Date.now();

  const pushWithCap = (entry) => {
    modal.lines.push(entry);
    if (modal.lines.length > 600) {
      modal.lines.shift();
      modal.truncatedHead = true;
      for (const key of Object.keys(liveMap)) {
        if (liveMap[key] >= 0) liveMap[key] -= 1;
      }
    }
  };

  if (meta?.replace === true && streamKey !== 'meta') {
    const idx = typeof liveMap[streamKey] === 'number' ? liveMap[streamKey] : -1;
    if (idx >= 0 && idx < modal.lines.length) {
      const prevHasVisible = stripAnsi(modal.lines[idx] ?? '').trim().length > 0;
      if (!hasVisible && prevHasVisible) {
        if (meta?.final === true) liveMap[streamKey] = -1;
        return;
      }
      modal.lines[idx] = styled;
      if (hasVisible && !meta?.isCommandEcho) modal._hasCommandOutput = true;
      if (meta?.final === true) liveMap[streamKey] = -1;
      return;
    }
    if (!hasVisible) {
      if (meta?.final === true) liveMap[streamKey] = -1;
      return;
    }
    pushWithCap(styled);
    if (!meta?.isCommandEcho) modal._hasCommandOutput = true;
    liveMap[streamKey] = meta?.final === true ? -1 : modal.lines.length - 1;
    return;
  }

  if (!hasVisible) {
    if (streamKey !== 'meta') liveMap[streamKey] = -1;
    if (modal.lines.length === 0) return;
    const prevBlank = stripAnsi(modal.lines[modal.lines.length - 1] ?? '').trim().length === 0;
    if (prevBlank) return;
    pushWithCap('');
    return;
  }

  pushWithCap(styled);
  if (!meta?.isCommandEcho) modal._hasCommandOutput = true;
  if (streamKey !== 'meta') {
    liveMap[streamKey] = meta?.final === true ? -1 : modal.lines.length - 1;
  }
}

/**
 * Trim trailing empty lines when a command finishes and append a muted empty-output note
 * if the command produced no visible output of its own.
 */
export function finalizeLogModalLines(modal) {
  if (!modal) return;
  if (!Array.isArray(modal.lines)) modal.lines = [];
  while (modal.lines.length > 0 && stripAnsi(modal.lines[modal.lines.length - 1] ?? '').trim().length === 0) {
    modal.lines.pop();
  }
  modal._streamLiveIdx = { stdout: -1, stderr: -1 };
  if (!modal._hasCommandOutput && modal.lines.length > 0) {
    const lastPlain = stripAnsi(modal.lines[modal.lines.length - 1] ?? '').trim();
    if (lastPlain !== NO_OUTPUT_NOTE) {
      modal.lines.push(theme.muted(NO_OUTPUT_NOTE));
    }
  }
}

/**
 * Return the normalized, visible log lines for rendering and scroll math:
 * trims trailing empty lines, collapses consecutive blanks, and shows an explicit
 * muted note when a completed command emitted zero visible non-empty lines.
 */
export function getEffectiveLogLines(m) {
  const raw = Array.isArray(m?.lines) ? m.lines : [];
  let end = raw.length;
  while (end > 0 && stripAnsi(raw[end - 1] ?? '').trim().length === 0) {
    end--;
  }
  const collapsed = [];
  let prevBlank = false;
  for (let i = 0; i < end; i++) {
    const line = raw[i];
    const blank = stripAnsi(line ?? '').trim().length === 0;
    if (blank) {
      if (collapsed.length === 0 || prevBlank) continue;
      prevBlank = true;
    } else {
      prevBlank = false;
    }
    collapsed.push(line);
  }
  if (m?.done && !m?.running && collapsed.length === 0) {
    return [theme.muted(NO_OUTPUT_NOTE)];
  }
  return collapsed;
}

function hasModalBlockedInstallScripts(m) {
  return Boolean(
    m &&
      !m.running &&
      m.done &&
      !m.cancelled &&
      Array.isArray(m.blockedInstallScripts) &&
      m.blockedInstallScripts.length > 0
  );
}

export function canModalApproveBlockedScripts(m) {
  if (!hasModalBlockedInstallScripts(m)) return false;
  if (Array.isArray(m.allowScriptsGroups) && m.allowScriptsGroups.some((g) => g?.prefixDir && Array.isArray(g?.pkgNames) && g.pkgNames.length > 0)) {
    return true;
  }
  return Boolean(
    m.allowScriptsRemediation?.canRunInPrefix &&
      Array.isArray(m.allowScriptsRemediation?.pkgNames) &&
      m.allowScriptsRemediation.pkgNames.length > 0
  );
}

/**
 * Build the color-coded completion outcome banner for a finished Log Modal.
 * Survives NO_COLOR (zero ANSI escapes) and --ascii mode, fitted to `maxWidth`.
 */
export function formatLogModalOutcomeBanner(m, maxWidth) {
  const isAscii = getIconMode() === 'ascii';
  const sep = isAscii ? '|' : '·';
  const dash = isAscii ? '-' : '—';
  const elapsedStr = formatLogModalElapsed(m);
  const safeW = Math.max(10, Math.floor(Number(maxWidth) || 78));

  const pickBanner = (candidates) =>
    clipRenderedLineForMode(
      candidates.find((cand) => visibleLength(cand) <= safeW) || candidates[candidates.length - 1],
      safeW,
      isAscii
    );

  if (m?.cancelled) {
    const glyph = isAscii ? '[X]' : icons.cancel;
    return pickBanner([
      ` ${c.bold(theme.warn(`${glyph} Cancelled`))} ${theme.warn(`(after ${elapsedStr}s)`)}`,
      ` ${c.bold(theme.warn(`${glyph} Cancelled`))} ${theme.warn(`(${elapsedStr}s)`)}`,
    ]);
  }

  if (m?.ok) {
    if (hasModalBlockedInstallScripts(m)) {
      const warnGlyph = isAscii ? '[!]' : icons.warn;
      const cnt = m.blockedInstallScripts.length;
      const canApprove = canModalApproveBlockedScripts(m);
      const lead = ` ${c.bold(theme.warn(`${warnGlyph} Updated with unreviewed install scripts`))}`;
      if (canApprove) {
        return pickBanner([
          `${lead} ${theme.warn(`(${cnt})`)} ${theme.subtle(`${dash} press`)} ${c.bold(theme.warn('[A]'))} ${theme.text('Approve policy')}`,
          `${lead} ${theme.subtle(dash)} ${c.bold(theme.warn('[A]'))} ${theme.text('Approve policy')}`,
          ` ${c.bold(theme.warn(`${warnGlyph} ${cnt} unreviewed script(s)`))} ${theme.subtle(dash)} ${c.bold(theme.warn('[A]'))} ${theme.text('Approve')}`,
          ` ${c.bold(theme.warn(`${warnGlyph} Unreviewed scripts (${cnt})`))} ${c.bold(theme.warn('[A]'))}`,
        ]);
      }
      return pickBanner([
        `${lead} ${theme.warn(`(${cnt})`)} ${theme.subtle(`${dash} review allowScripts policy`)}`,
        ` ${c.bold(theme.warn(`${warnGlyph} ${cnt} unreviewed install script(s)`))} ${theme.subtle(`${dash} review allowScripts`)}`,
        ` ${c.bold(theme.warn(`${warnGlyph} Unreviewed scripts (${cnt})`))}`,
      ]);
    }
    const glyph = isAscii ? '[OK]' : icons.check;
    const hasExitCode = Number.isInteger(m.exitCode);
    const delta = formatVersionDelta(m.beforeVersion, m.afterVersion);
    const deltaPart = delta ? ` ${theme.muted(sep)} ${c.bold(theme.accent2(delta))}` : '';
    const okDetail = hasExitCode ? `exit ${m.exitCode} ${sep} ${elapsedStr}s` : `${elapsedStr}s`;
    return pickBanner([
      ` ${c.bold(theme.ok(`${glyph} Succeeded`))} ${theme.ok(`(${okDetail})`)}${deltaPart}`,
      ` ${c.bold(theme.ok(`${glyph} Succeeded`))} ${theme.ok(`(${elapsedStr}s)`)}${deltaPart}`,
      ` ${c.bold(theme.ok(`${glyph} Succeeded`))} ${theme.ok(hasExitCode ? `(exit ${m.exitCode})` : `(${elapsedStr}s)`)}`,
    ]);
  }

  const glyph = isAscii ? '[ERR]' : icons.error;
  const exitPart = Number.isInteger(m?.exitCode)
    ? `exit ${m.exitCode}`
    : typeof m?.signal === 'string' && m.signal.trim()
      ? `signal ${sanitizeText(m.signal.trim())}`
      : null;
  const detail = exitPart ? `${exitPart} ${sep} ${elapsedStr}s` : `${elapsedStr}s`;
  const lead = ` ${c.bold(theme.err(`${glyph} Failed`))} ${theme.err(`(${detail})`)}`;
  return pickBanner([
    `${lead} ${theme.subtle(`${dash} press`)} ${c.bold(theme.accent2('[a]'))} ${theme.text('Ask Agent')}, ${c.bold(theme.text('[c]'))} ${theme.subtle('Copy log')}, ${theme.subtle('or')} ${c.bold(theme.text('[B]'))} ${theme.subtle('Report bug')}`,
    `${lead} ${theme.subtle(dash)} ${c.bold(theme.accent2('[a]'))} ${theme.text('Ask Agent')}, ${c.bold(theme.text('[c]'))} ${theme.subtle('Copy log')}, ${theme.subtle('or')} ${c.bold(theme.text('[B]'))} ${theme.subtle('Report bug')}`,
    `${lead} ${theme.subtle(dash)} ${c.bold(theme.accent2('[a]'))} ${theme.text('Ask Agent')}, ${c.bold(theme.text('[c]'))} ${theme.subtle('Copy')}, ${c.bold(theme.text('[B]'))} ${theme.subtle('Report bug')}`,
    `${lead} ${theme.subtle(dash)} ${c.bold(theme.accent2('[a]'))} ${theme.text('Agent')}, ${c.bold(theme.text('[c]'))} ${theme.subtle('Copy')}, ${c.bold(theme.text('[B]'))} ${theme.subtle('Bug')}`,
    lead,
  ]);
}

/**
 * Build a concise plain-text Activity & Notices toast summarizing a completed Log Modal.
 */
export function formatLogModalOutcomeNotice(m) {
  if (!m) return null;
  const isAscii = getIconMode() === 'ascii';
  const sep = isAscii ? '|' : '·';
  const label = sanitizeText(m.actionLabel || m.title || 'Command').trim() || 'Command';
  const elapsedStr = formatLogModalElapsed(m);

  if (m.cancelled) {
    return {
      level: 'warn',
      text: `${label} cancelled (after ${elapsedStr}s)`,
    };
  }
  if (m.ok) {
    if (hasModalBlockedInstallScripts(m)) {
      const cnt = m.blockedInstallScripts.length;
      return {
        level: 'warn',
        text: `${label} updated with ${cnt} unreviewed install script(s) — review in Doctor or approve allowScripts policy`,
      };
    }
    const hasExitCode = Number.isInteger(m.exitCode);
    const delta = formatVersionDelta(m.beforeVersion, m.afterVersion);
    const baseDetail = hasExitCode ? `exit ${m.exitCode} ${sep} ${elapsedStr}s` : `${elapsedStr}s`;
    const detail = delta ? `${baseDetail} ${sep} ${delta}` : baseDetail;
    return {
      level: 'ok',
      text: `${label} succeeded (${detail})`,
    };
  }
  const exitPart = Number.isInteger(m.exitCode)
    ? `exit ${m.exitCode}`
    : typeof m.signal === 'string' && m.signal.trim()
      ? `signal ${sanitizeText(m.signal.trim())}`
      : null;
  const detail = exitPart ? `${exitPart} ${sep} ${elapsedStr}s` : `${elapsedStr}s`;
  return {
    level: 'error',
    text: `${label} failed (${detail})`,
  };
}

export function getLogModalLayout(m, totalH) {
  const canRestart = Boolean(!m?.running && m?.done && m?.ok && m?.allowRestart);
  const boxInnerH = Math.max(1, Math.floor(Number(totalH) || 0) - 2);
  const showDualFooter = canRestart && boxInnerH >= 6;
  const footerRows = showDualFooter ? 3 : 2;
  const hasBatch = Boolean(
    m?.batch && typeof m.batch === 'object' && Number(m.batch.total) > 0 && boxInnerH >= footerRows + 3
  );
  const batchHeaderRows = hasBatch ? 2 : 0;
  const hasOutcome = Boolean(!m?.running && m?.done);
  const availAfterBatch = boxInnerH - footerRows - batchHeaderRows;
  const outcomeBannerRows = !hasOutcome ? 0 : availAfterBatch >= 3 ? 2 : availAfterBatch >= 2 ? 1 : 0;
  const viewportH = Math.max(1, boxInnerH - footerRows - batchHeaderRows - outcomeBannerRows);
  return {
    canRestart,
    boxInnerH,
    showDualFooter,
    footerRows,
    hasBatch,
    batchHeaderRows,
    hasOutcome,
    outcomeBannerRows,
    viewportH,
  };
}

export function getLogModalViewportHeight(m, totalH) {
  return getLogModalLayout(m, totalH).viewportH;
}

export function scrollLogModal(m, delta, totalH) {
  if (!m) return;
  const viewportH = getLogModalViewportHeight(m, totalH);
  const totalLines = getEffectiveLogLines(m).length;
  const maxOff = Math.max(0, totalLines - viewportH);
  const curOff = m.follow !== false ? maxOff : Math.min(maxOff, Math.max(0, m.scrollOffset ?? maxOff));
  const step = Number.isFinite(delta) ? Math.trunc(delta) : 0;
  const next = Math.max(0, Math.min(maxOff, curOff + step));
  m.scrollOffset = next;
  if (step < 0) {
    m.follow = false;
  } else if (step > 0 && next >= maxOff) {
    m.follow = true;
  }
}

export function renderLogModal(m, totalW, totalH, spinIdx, opts = {}) {
  const { canRestart, showDualFooter, hasBatch, batchHeaderRows, outcomeBannerRows, viewportH } =
    getLogModalLayout(m, totalH);
  const innerW = Math.max(20, totalW - 2);
  const isAscii = getIconMode() === 'ascii';
  const sepDot = isAscii ? '|' : '·';
  const scrollKeys = isAscii ? '^/v' : '↑/↓';
  const elapsed = formatLogModalElapsed(m);
  const silentSec = Math.floor((Date.now() - (m.lastOutputAt || m.startedAt || Date.now())) / 1000);
  const defaultFrames = isAscii ? ASCII_SPINNER_FRAMES : SPINNER_FRAMES;
  const customSpinGlyph =
    typeof opts?.spinGlyph === 'string' &&
    opts.spinGlyph.length > 0 &&
    (!isAscii || !/[^\x20-\x7e]/.test(opts.spinGlyph))
      ? opts.spinGlyph
      : null;
  const activityGlyph = customSpinGlyph || defaultFrames[(spinIdx || 0) % defaultFrames.length];

  const rightTitle = m.running
    ? `${theme.accent(activityGlyph)} ${theme.warn(`running ${sepDot} ${elapsed}s`)}`
    : m.cancelled
      ? theme.warn(`${isAscii ? '[X]' : icons.cancel} cancelled ${sepDot} ${elapsed}s`)
      : m.ok && hasModalBlockedInstallScripts(m)
        ? theme.warn(`${isAscii ? '[!]' : icons.warn} scripts blocked ${sepDot} ${elapsed}s`)
        : m.ok
          ? theme.ok(`${isAscii ? '[OK]' : icons.check} done ${sepDot} ${elapsed}s`)
          : theme.err(`${isAscii ? '[ERR]' : icons.error} failed ${sepDot} ${elapsed}s`);

  const lines = getEffectiveLogLines(m);
  const totalLines = lines.length;
  const isFollowing = m.follow !== false;
  const maxOffset = Math.max(0, totalLines - viewportH);
  const offset = isFollowing ? maxOffset : Math.max(0, Math.min(m.scrollOffset || 0, maxOffset));
  const slice = lines.slice(offset, offset + viewportH);
  const unseenLines = isFollowing ? 0 : Math.max(0, totalLines - (offset + viewportH));

  const followBadge = isFollowing
    ? c.bold(theme.ok('[FOLLOW]'))
    : c.bold(theme.warn(unseenLines > 0 ? `[PAUSED ${sepDot} +${unseenLines}]` : '[PAUSED]'));
  const followHints = isFollowing
    ? `${theme.keyCap(scrollKeys)} ${theme.subtle('scroll')}  ${theme.keyCap('G')} ${theme.subtle('follow')}`
    : `${theme.keyCap('G')} ${theme.ok('resume follow')}  ${theme.keyCap(scrollKeys)} ${theme.subtle('scroll')}`;

  const content = [];
  if (hasBatch) {
    const totalBatch = Math.max(1, Math.floor(Number(m.batch.total)));
    const doneCount = Math.max(0, Math.min(totalBatch, Number(m.batch.completed) || 0));
    const currentNum = Math.max(1, Math.min(totalBatch, Number(m.batch.current) || doneCount || 1));
    const computedPct = Math.round(
      ((m.running ? Math.max(doneCount, currentNum - 1) : doneCount) / totalBatch) * 100
    );
    const pct =
      typeof m.progressPct === 'number' && Number.isFinite(m.progressPct)
        ? Math.max(0, Math.min(100, Math.round(m.progressPct)))
        : Math.max(0, Math.min(100, computedPct));
    const barW = Math.max(8, Math.min(20, Math.floor(innerW * 0.24)));
    const bar = renderProgressBar(pct, 100, barW, {
      fillStyle: m.done && !m.ok ? theme.warn : theme.ok,
    });
    const statusText = m.running
      ? `${currentNum}/${totalBatch} (${pct}%) ${sepDot} ${sanitizeText(m.batch.currentLabel || (isAscii ? 'Working...' : 'Working…'))}`
      : `${doneCount}/${totalBatch} ${sepDot} ${theme.ok(`${isAscii ? '[OK]' : icons.check} ${m.batch.succeeded || 0} ok`)}` +
        `${m.batch.failed ? ` ${theme.err(`${isAscii ? '[ERR]' : icons.error} ${m.batch.failed} failed`)}` : ''}` +
        `${m.cancelled ? ` ${theme.warn('cancelled')}` : ''}`;
    content.push(clipRenderedLineForMode(` ${bar} ${statusText}`, innerW, isAscii));
    content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
  }

  for (const l of slice) {
    content.push(' ' + clipRenderedLineForMode(l, innerW - 2, isAscii));
  }
  while (content.length < batchHeaderRows + viewportH) content.push('');

  if (outcomeBannerRows > 0) {
    if (outcomeBannerRows >= 2) {
      content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
    }
    content.push(formatLogModalOutcomeBanner(m, innerW));
  }

  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));

  const pickFooter = (candidates) =>
    clipRenderedLineForMode(
      candidates.find((cand) => visibleLength(cand) <= innerW) || candidates[candidates.length - 1],
      innerW,
      isAscii
    );

  if (canRestart) {
    const lead = innerW >= 70 ? ` ${theme.ok(icons.pointer)} ` : ' ';
    const restartPrompt =
      `${lead}${c.bold(theme.ok('Press [R] to Restart hm now'))}  ${theme.muted(sepDot)}  ` +
      `${c.bold(theme.text('[Enter/Esc]'))} ${theme.subtle('Stay in current session')}`;
    content.push(paintSelectedRow(restartPrompt, innerW));
    if (showDualFooter) {
      content.push(
        pickFooter([
          ` ${followBadge}  ${theme.keyCap('c')} ${theme.subtle('copy')}  ${theme.keyCap('a')} ${theme.accent2('ask agent')}  ${theme.keyCap('B')} ${theme.subtle('bug')}  ${followHints}`,
          ` ${followBadge}  ${theme.keyCap('c')} ${theme.subtle('copy')}  ${theme.keyCap('a')} ${theme.accent2('agent')}  ${theme.keyCap('B')} ${theme.subtle('bug')}  ${theme.keyCap(scrollKeys)} ${theme.subtle('scroll')}`,
          ` ${followBadge}  ${theme.keyCap('c')} ${theme.subtle('copy')}  ${theme.keyCap('a')} ${theme.accent2('agent')}  ${theme.keyCap('B')} ${theme.subtle('bug')}`,
        ])
      );
    }
  } else if (m.running) {
    const dash = isAscii ? '-' : '—';
    const quietNote = silentSec >= 5 ? theme.muted(` (no output for ${silentSec}s ${dash} still running)`) : '';
    const quietNoteShort = silentSec >= 5 ? theme.muted(` (no output for ${silentSec}s)`) : '';
    const cancelKey = theme.keyCap(m.escCancels ? 'Esc' : 'x');
    content.push(
      pickFooter([
        ` ${followBadge}  ${followHints}  ${theme.keyCap('c')} ${theme.subtle('copy')}  ${cancelKey} ${theme.err('cancel')}${quietNote}`,
        ` ${followBadge}  ${theme.keyCap(scrollKeys)} ${theme.subtle('scroll')}  ${theme.keyCap('c')} ${theme.subtle('copy')}  ${cancelKey} ${theme.err('cancel')}${quietNoteShort}`,
        ` ${followBadge}  ${theme.keyCap('c')} ${theme.subtle('copy')}  ${cancelKey} ${theme.err('cancel')}  ${theme.keyCap(scrollKeys)} ${theme.subtle('scroll')}`,
      ])
    );
  } else if (canModalApproveBlockedScripts(m)) {
    content.push(
      pickFooter([
        ` ${followBadge}  ${theme.keyCap('A')} ${c.bold(theme.warn('Approve scripts policy'))}  ${theme.keyCap('Enter')} ${theme.text('done')}  ${theme.keyCap('c')} ${theme.subtle('copy')}  ${theme.keyCap('a')} ${theme.accent2('agent')}  ${theme.keyCap('B')} ${theme.subtle('bug')}`,
        ` ${followBadge}  ${theme.keyCap('A')} ${c.bold(theme.warn('Approve policy'))}  ${theme.keyCap('Enter')} ${theme.text('done')}  ${theme.keyCap('c')} ${theme.subtle('copy')}  ${theme.keyCap('B')} ${theme.subtle('bug')}`,
        ` ${theme.keyCap('A')} ${c.bold(theme.warn('Approve'))}  ${theme.keyCap('Enter')} ${theme.text('done')}  ${theme.keyCap('c')} ${theme.subtle('copy')}`,
      ])
    );
  } else {
    content.push(
      pickFooter([
        ` ${followBadge}  ${theme.keyCap('Enter')} ${theme.text('Return & refresh')}  ${theme.keyCap('c')} ${theme.subtle('copy')}  ${theme.keyCap('a')} ${theme.accent2('ask agent')}  ${theme.keyCap('B')} ${theme.subtle('bug')}  ${followHints}`,
        ` ${followBadge}  ${theme.keyCap('Enter')} ${theme.text('done')}  ${theme.keyCap('c')} ${theme.subtle('copy')}  ${theme.keyCap('a')} ${theme.accent2('ask agent')}  ${theme.keyCap('B')} ${theme.subtle('bug')}`,
        ` ${followBadge}  ${theme.keyCap('Enter')} ${theme.text('done')}  ${theme.keyCap('c')} ${theme.subtle('copy')}  ${theme.keyCap('a')} ${theme.accent2('agent')}  ${theme.keyCap('B')} ${theme.subtle('bug')}`,
      ])
    );
  }

  return renderBox({
    title: c.bold(theme.text(sanitizeText(m.title))),
    rightTitle,
    width: totalW,
    height: totalH,
    content,
    focused: true,
    scrollbar: { offset, visible: viewportH, total: totalLines },
  });
}

function normalizeAsciiChrome(str, isAscii) {
  const safe = sanitizeText(String(str ?? ''));
  if (!isAscii) return safe;
  return safe
    .replaceAll('—', '-')
    .replaceAll('–', '-')
    .replaceAll('·', '|')
    .replaceAll('…', '...')
    .replaceAll('↑', '^')
    .replaceAll('↓', 'v')
    .replaceAll('→', '->')
    .replaceAll('←', '<-')
    .replaceAll('±', '+/-')
    .replaceAll('×', 'x')
    .replaceAll('●', '*')
    .replaceAll('■', '#')
    .replaceAll('▌', '_');
}

/**
 * Pure renderer for the scrollable Bug Report Preview modal (#206).
 * Strictly bounded to totalW x totalH, grapheme-safe, NO_COLOR-safe, and --ascii-safe.
 */
export function renderBugReportModal(bm, totalW, totalH, opts = null) {
  const safeW = Math.max(40, Math.floor(Number(totalW) || 80));
  const safeH = Math.max(10, Math.floor(Number(totalH) || 24));
  const boxW = Math.min(safeW, Math.max(Math.min(58, safeW), Math.min(96, safeW - 4)));
  const boxH = Math.min(safeH, Math.max(Math.min(12, safeH), Math.min(28, safeH - 2)));
  const innerW = Math.max(20, boxW - 2);
  const innerH = Math.max(6, boxH - 2);
  const isAscii = getIconMode() === 'ascii';
  const sep = isAscii ? '|' : '·';
  const warnGlyph = isAscii ? '!' : icons.warn;
  const scrollKeys = isAscii ? '^v' : '↑↓';

  const contextLabel =
    bm?.contextKind === 'log'
      ? 'Command Log'
      : bm?.contextKind === 'item'
        ? 'Item Details'
        : bm?.contextKind === 'doctor'
          ? 'Doctor Diagnostics'
          : bm?.contextKind === 'notice'
            ? 'Notices & Errors'
            : bm?.contextKind === 'preview'
              ? 'Preview Output'
              : 'General';
  const enabled = bm?.bugReportEnabled !== false;
  const diagScope = resolveDiagnosticScope(bm || {});
  const diagOn = diagScope !== 'off';
  const guidOn = bm?.includeEnvironmentId !== false;
  const isBrowserOnly = bm?.ghStatus === 'browser-only';
  const isOffline = bm?.ghStatus === 'offline';
  const ghReady = enabled && !isBrowserOnly && !isOffline && bm?.ghStatus === 'ready';
  const ghTimedOut = enabled && !isBrowserOnly && !isOffline && bm?.ghStatus === 'timeout';
  const ghUnavailable = enabled && !isBrowserOnly && !isOffline && bm?.ghStatus === 'unavailable';
  const hasGhInstaller = Boolean(bm?.ghInstallAction?.cmd);
  const submittingLabel =
    bm?.submittingAction === 'browser' ? 'opening browser...' : 'submitting via gh...';
  const diagText =
    innerW >= 80 ? `Diagnostics: ${DIAGNOSTIC_SCOPE_LABELS[diagScope]}` : `Diag: ${diagScope}`;
  const diagBadge = diagOn ? theme.ok(diagText) : theme.muted(diagText);
  const guidBadge = guidOn ? theme.ok('GUID: ON') : theme.muted('GUID: OFF');
  const ghBadge = !enabled
    ? theme.warn('submission disabled in Preferences')
    : bm?.submitting
      ? theme.accent(submittingLabel)
      : isOffline
        ? theme.warn('offline mode')
        : isBrowserOnly
          ? theme.muted('browser draft ([E]/[D] for gh)')
          : bm?.ghStatus === 'ready'
            ? theme.ok('gh CLI ready')
            : bm?.ghStatus === 'checking'
              ? theme.muted('checking gh...')
              : bm?.ghStatus === 'timeout'
                ? theme.warn('gh auth timed out')
                : bm?.ghStatus === 'unauthenticated'
                  ? theme.muted('gh not logged in')
                  : hasGhInstaller
                    ? theme.muted('gh not installed')
                    : theme.muted('gh not installed (hm install util-gh)');

  const safeTitle = sanitizeText(String(bm?.title || 'Bug report'));
  const clipHeader = (s) => {
    const out = truncateVisible(s, innerW);
    return isAscii ? out.replaceAll('…', '...') : out;
  };
  const headerLines = [
    clipHeader(` ${theme.muted('Title:')} ${c.bold(theme.text(safeTitle))}`),
    clipHeader(` ${theme.muted('Source:')} ${theme.accent2(contextLabel)} ${theme.muted(sep)} ${diagBadge} ${theme.muted(sep)} ${guidBadge} ${theme.muted(sep)} ${ghBadge}`),
  ];

  const isEditing = Boolean(bm?.editingDescription);
  let bannerText = '';
  if (isEditing) {
    const cursor = isAscii ? '_' : '█';
    const labelStr = ' Description: ';
    const rawBuf = sanitizeText(String(bm?.editBuffer || '')).replace(/[\r\n\t]+/g, ' ');
    const bufBudget = Math.max(8, innerW - visibleLength(labelStr) - 2);
    let shownBuf = rawBuf;
    const rawBufW = visibleLength(rawBuf);
    if (rawBufW > bufBudget) {
      const ell = isAscii ? '...' : '…';
      const ellW = ell.length;
      const tailW = Math.max(1, bufBudget - ellW);
      shownBuf = ell + sliceVisible(rawBuf, Math.max(0, rawBufW - tailW), rawBufW, { plain: true });
    }
    const editLine = ` ${c.bold(theme.accent2('Description:'))} ${theme.text(shownBuf)}${theme.accent(cursor)}`;
    headerLines.push(paintSelectedRow(truncateVisible(editLine, innerW), innerW));
  } else {
    if (!enabled) {
      bannerText =
        innerW >= 74
          ? `${warnGlyph} Outbound bug submission is OFF in Preferences ([P]). [C] Copy still works.`
          : `${warnGlyph} Submission OFF in Prefs ([P]). [C] Copy works.`;
    } else if (isOffline) {
      bannerText =
        innerW >= 74
          ? `${warnGlyph} Offline mode is active — outbound submission is disabled. [C] Copy still works.`
          : `${warnGlyph} Offline mode active. [C] Copy works.`;
    } else if (bm?.submitting) {
      bannerText =
        bm?.submittingAction === 'browser'
          ? `${warnGlyph} Opening GitHub issue in browser${isAscii ? '...' : '…'}`
          : `${warnGlyph} Creating GitHub issue via gh CLI${isAscii ? '...' : '…'}`;
    } else if (bm?.urlTruncated) {
      bannerText =
        innerW >= 80
          ? `${warnGlyph} Body exceeds browser URL limit - [O] copies full redacted report to clipboard.`
          : `${warnGlyph} URL truncated - [O] copies full report to clipboard`;
    } else if (isBrowserOnly) {
      bannerText =
        innerW >= 72
          ? `${warnGlyph} Press [E] to edit, [D] to attach diagnostics, or [O] for browser.`
          : `${warnGlyph} [E] edit, [D] diag, or [O] browser.`;
    } else if (ghUnavailable && !hasGhInstaller) {
      bannerText =
        innerW >= 72
          ? `${warnGlyph} GitHub CLI (gh) not installed — run \`hm install util-gh\` or press [O] for browser.`
          : `${warnGlyph} gh missing: run \`hm install util-gh\` or [O] browser.`;
    }
    if (bannerText && innerH >= 8) {
      headerLines.push(truncateVisible(` ${theme.warn(normalizeAsciiChrome(bannerText, isAscii))}`, innerW));
    }
  }
  headerLines.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));

  const rawBodyLines = String(bm?.body || '').split('\n');
  const wrapped = [];
  const wrapWidth = Math.max(12, innerW - 3);
  for (const raw of rawBodyLines) {
    // Preserve non-Latin report text faithfully (never mangle into '?') even under --ascii chrome mode
    const clean = sanitizeText(String(raw ?? ''));
    if (!clean) {
      wrapped.push('');
    } else {
      for (const wLine of wrapText(clean, wrapWidth)) {
        wrapped.push(wLine);
      }
    }
  }

  const rawStatusMsg =
    typeof bm?.statusMessage === 'string' && bm.statusMessage.trim()
      ? normalizeAsciiChrome(bm.statusMessage.trim(), isAscii)
      : '';
  const showStatusRow = Boolean(rawStatusMsg) && innerH >= headerLines.length + 4;
  const footerChrome = showStatusRow ? 3 : 2; // separator rule + [status row] + action line
  const bodyCap = Math.max(1, innerH - headerLines.length - footerChrome);
  const maxOff = Math.max(0, wrapped.length - bodyCap);
  const off = Math.max(0, Math.min(Math.floor(Number(bm?.scrollOffset) || 0), maxOff));

  const slice = wrapped.slice(off, off + bodyCap);
  const content = [...headerLines];
  for (const l of slice) {
    content.push(' ' + truncateVisible(theme.text(l), innerW - 2));
  }
  while (content.length < headerLines.length + bodyCap) {
    content.push('');
  }
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));

  if (showStatusRow) {
    const kind = bm?.statusKind || 'info';
    const prefix =
      kind === 'ok'
        ? theme.ok(isAscii ? '[OK]' : icons.check)
        : kind === 'error'
          ? theme.err(c.bold(isAscii ? '[ERR]' : icons.error))
          : kind === 'warn'
            ? theme.warn(c.bold(warnGlyph))
            : theme.info(isAscii ? '*' : '·');
    const msgStyle =
      kind === 'ok' ? theme.ok : kind === 'error' ? theme.err : kind === 'warn' ? theme.warn : theme.subtle;
    content.push(truncateVisible(` ${prefix} ${msgStyle(rawStatusMsg)}`, innerW));
  }

  const diagSeg = `${theme.keyCap('D')} ${diagOn ? theme.ok(`diag:${diagScope}`) : theme.subtle('diag')}`;
  const guidSeg = `${theme.keyCap('U')} ${guidOn ? theme.ok('guid:on') : theme.subtle('guid:off')}`;
  const editSeg = `${theme.keyCap('E')} ${theme.accent2('edit')}`;
  const makeCand = (prefix, suffix) => ({
    prefix,
    editSeg,
    line: `${prefix}${editSeg}${suffix}`,
  });

  let footerCandidates;
  if (isEditing) {
    footerCandidates = [
      {
        prefix: null,
        editSeg: null,
        line: ` ${theme.keyCap('Enter')} ${c.bold(theme.ok('Save'))}  ${theme.keyCap('Ctrl+U')} ${theme.subtle('clear')}  ${theme.keyCap('Esc')} ${theme.text('Cancel')}`,
      },
      {
        prefix: null,
        editSeg: null,
        line: ` ${theme.keyCap('Enter')} ${c.bold(theme.ok('Save'))}  ${theme.keyCap('Esc')} ${theme.text('Cancel')}`,
      },
    ];
  } else if (bm?.submitting) {
    const busyText =
      bm?.submittingAction === 'browser' ? 'Opening browser...' : 'Submitting via gh CLI...';
    footerCandidates = [
      {
        prefix: null,
        editSeg: null,
        line: ` ${theme.warn(busyText)}  ${theme.keyCap('Esc')} ${theme.subtle('cancel')}`,
      },
    ];
  } else if (!enabled || isOffline) {
    footerCandidates = [
      makeCand(' ', `  ${diagSeg}  ${guidSeg}  ${theme.keyCap('C')} ${c.bold(theme.ok('Copy'))}  ${theme.keyCap(scrollKeys)} ${theme.subtle('scroll')}  ${theme.keyCap('Esc')} ${theme.text('close')}`),
      makeCand(' ', `  ${diagSeg}  ${guidSeg}  ${theme.keyCap('C')} ${c.bold(theme.ok('Copy'))}  ${theme.keyCap('Esc')} ${theme.text('close')}`),
      makeCand(' ', `  ${theme.keyCap('C')} ${c.bold(theme.ok('Copy'))}  ${theme.keyCap('Esc')} ${theme.text('close')}`),
    ];
  } else if (ghReady) {
    footerCandidates = [
      makeCand(
        ` ${theme.keyCap('O')}/${theme.keyCap('Enter')} ${c.bold(theme.ok('Browser'))}  ${theme.keyCap('G')} ${theme.accent2('gh issue')}  `,
        `  ${diagSeg}  ${guidSeg}  ${theme.keyCap('C')} ${theme.subtle('copy')}  ${theme.keyCap(scrollKeys)} ${theme.subtle('scroll')}  ${theme.keyCap('Esc')} ${theme.text('close')}`
      ),
      makeCand(
        ` ${theme.keyCap('O')} ${c.bold(theme.ok('Browser'))}  ${theme.keyCap('G')} ${theme.accent2('gh')}  `,
        `  ${diagSeg}  ${guidSeg}  ${theme.keyCap('C')} ${theme.subtle('copy')}  ${theme.keyCap('Esc')} ${theme.text('close')}`
      ),
      makeCand(
        ` ${theme.keyCap('O')} ${theme.ok('Web')}  ${theme.keyCap('G')} ${theme.accent2('gh')}  `,
        `  ${theme.keyCap('C')} ${theme.subtle('copy')}  ${theme.keyCap('Esc')} ${theme.text('close')}`
      ),
    ];
  } else if (ghTimedOut) {
    footerCandidates = [
      makeCand(
        ` ${theme.keyCap('O')}/${theme.keyCap('Enter')} ${c.bold(theme.ok('Browser'))}  ${theme.keyCap('G')} ${theme.warn('retry gh')}  `,
        `  ${diagSeg}  ${guidSeg}  ${theme.keyCap('C')} ${theme.subtle('copy')}  ${theme.keyCap(scrollKeys)} ${theme.subtle('scroll')}  ${theme.keyCap('Esc')} ${theme.text('close')}`
      ),
      makeCand(
        ` ${theme.keyCap('O')} ${c.bold(theme.ok('Browser'))}  ${theme.keyCap('G')} ${theme.warn('retry gh')}  `,
        `  ${guidSeg}  ${theme.keyCap('C')} ${theme.subtle('copy')}  ${theme.keyCap('Esc')} ${theme.text('close')}`
      ),
    ];
  } else if (ghUnavailable && hasGhInstaller) {
    footerCandidates = [
      makeCand(
        ` ${theme.keyCap('O')}/${theme.keyCap('Enter')} ${c.bold(theme.ok('Browser'))}  ${theme.keyCap('I')} ${theme.accent2('Install gh')}  `,
        `  ${diagSeg}  ${guidSeg}  ${theme.keyCap('C')} ${theme.subtle('copy')}  ${theme.keyCap(scrollKeys)} ${theme.subtle('scroll')}  ${theme.keyCap('Esc')} ${theme.text('close')}`
      ),
      makeCand(
        ` ${theme.keyCap('O')} ${c.bold(theme.ok('Browser'))}  ${theme.keyCap('I')} ${theme.accent2('Install gh')}  `,
        `  ${diagSeg}  ${guidSeg}  ${theme.keyCap('C')} ${theme.subtle('copy')}  ${theme.keyCap('Esc')} ${theme.text('close')}`
      ),
      makeCand(
        ` ${theme.keyCap('O')} ${theme.ok('Web')}  ${theme.keyCap('I')} ${theme.accent2('gh')}  `,
        `  ${theme.keyCap('C')} ${theme.subtle('copy')}  ${theme.keyCap('Esc')} ${theme.text('close')}`
      ),
    ];
  } else {
    footerCandidates = [
      makeCand(
        ` ${theme.keyCap('O')}/${theme.keyCap('Enter')} ${c.bold(theme.ok('Open in Browser'))}  `,
        `  ${diagSeg}  ${guidSeg}  ${theme.keyCap('C')} ${theme.subtle('copy')}  ${theme.keyCap(scrollKeys)} ${theme.subtle('scroll')}  ${theme.keyCap('Esc')} ${theme.text('close')}`
      ),
      makeCand(
        ` ${theme.keyCap('O')} ${c.bold(theme.ok('Browser'))}  `,
        `  ${diagSeg}  ${guidSeg}  ${theme.keyCap('C')} ${theme.subtle('copy')}  ${theme.keyCap(scrollKeys)} ${theme.subtle('scroll')}  ${theme.keyCap('Esc')} ${theme.text('close')}`
      ),
      makeCand(
        ` ${theme.keyCap('O')} ${theme.ok('Web')}  `,
        `  ${theme.keyCap('C')} ${theme.subtle('copy')}  ${theme.keyCap('Esc')} ${theme.text('close')}`
      ),
    ];
  }
  const picked =
    footerCandidates.find((cand) => visibleLength(cand.line) <= innerW) ||
    footerCandidates[footerCandidates.length - 1];
  const footerRowOffset = 1 + content.length; // 0-based row inside rendered box (row 0 = top border)
  content.push(truncateVisible(isAscii ? picked.line.replaceAll('…', '...') : picked.line, innerW));

  if (opts?.meta && typeof opts.meta === 'object') {
    opts.meta.maxScroll = maxOff;
    opts.meta.viewportH = bodyCap;
    opts.meta.totalLines = wrapped.length;
    if (picked.prefix !== null && picked.editSeg !== null && footerRowOffset <= innerH) {
      const editStart = 1 + visibleLength(picked.prefix);
      const editEnd = Math.min(innerW, editStart + visibleLength(picked.editSeg) - 1);
      opts.meta.editBtnRange = editStart <= innerW ? { rowOffset: footerRowOffset, start: editStart, end: editEnd } : null;
    } else {
      opts.meta.editBtnRange = null;
    }
  }

  const endLine = Math.min(wrapped.length, off + bodyCap);
  const rightTitle =
    wrapped.length > bodyCap
      ? theme.muted(`${off + 1}-${endLine}/${wrapped.length}`)
      : theme.muted(`${wrapped.length} lines`);

  const errorTabCount = Math.max(0, Math.floor(Number(bm?.errorTabCount) || 0));
  const reportTitle = c.bold(theme.accent('Bug Report Preview'));
  return renderBox({
    // The Recorded Errors tab is always one `Tab` away; the title names it only when it has content (#675).
    title: errorTabCount > 0 && innerW >= 60 ? `${reportTitle} ${theme.muted(isAscii ? '|' : '·')} ${theme.muted(`Tab: Recorded Errors (${errorTabCount})`)}` : reportTitle,
    rightTitle,
    width: boxW,
    height: boxH,
    content: content.slice(0, innerH),
    focused: true,
    scrollbar: { offset: off, visible: bodyCap, total: wrapped.length },
  });
}
