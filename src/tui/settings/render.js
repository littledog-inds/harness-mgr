import { shortcutCells, shortcutFooter } from '../settings-shortcuts.js';
import { buildModalFooter } from '../primitives.js';
import { DEFAULT_CONFIG, getConfigPath } from '../../config.js';
import {
  c,
  theme,
  BOX,
  icons,
  visibleLength,
  segmentGraphemes,
  paintSelectedRow,
  renderBox,
  joinHorizontal,
  sanitizeText,
  highlightMatchedText,
  findSubstringMatchPositions,
} from '../../ansi.js';
import { CATEGORY_MAP, SETTINGS_CATEGORIES, getClampedCategoryIdx } from './schema.js';
import { getSettingsRows, getVisibleSettingsRows } from './rows.js';
import { computeScrollWindow, getBoxDimensions, getMainBodyLayout, settingsCategoryWidth } from './layout.js';
import { createSettingsModalState } from './state.js';
import {
  buildConfirmClearDataView,
  buildConfirmResetView,
  buildEditUrlView,
  buildIgnorePickerView,
  buildPinPickerView,
  clipText,
  getGlyphs,
  makeModalResult,
  padCell,
  ruleLine,
} from './render-submodals.js';

function formatMainValue(row, valMaxW, g) {
  switch (row.kind) {
    case 'boolean':
      if (row.isSessionOverride) {
        const effOn = typeof row.effectiveValue === 'boolean' ? row.effectiveValue : Boolean(row.value);
        const icon = effOn ? icons.ok : icons.avail;
        return theme.warn(`${icon} ${clipText(row.displayValue, Math.max(6, valMaxW - 2))}`);
      }
      return row.value
        ? theme.ok(c.bold(`${icons.ok} ON`))
        : theme.muted(`${icons.avail} OFF`);
    case 'tri-bool':
      if (row.value === true) return theme.ok(c.bold(`${g.left} ON ${g.right}`));
      if (row.value === false) return theme.warn(`${g.left} OFF ${g.right}`);
      return theme.subtle(`${g.left} ${clipText(row.displayValue, Math.max(6, valMaxW - 4))} ${g.right}`);
    case 'tri-inspector':
      if (row.value === 'split' || row.value === 'popup') {
        return theme.accent2(c.bold(`${g.left} ${row.displayValue} ${g.right}`));
      }
      return theme.subtle(`${g.left} ${clipText(row.displayValue, Math.max(6, valMaxW - 4))} ${g.right}`);
    case 'locked':
      return theme.muted(`${icons.ok} ${clipText(row.displayValue, Math.max(6, valMaxW - 2))}`);
    case 'enum':
      return row.isCliOverride || row.isSessionOverride
        ? theme.warn(`${g.left} ${clipText(row.displayValue, Math.max(6, valMaxW - 4))} ${g.right}`)
        : theme.accent2(`${g.left} ${clipText(row.displayValue, Math.max(6, valMaxW - 4))} ${g.right}`);
    case 'theme':
      return `${(row.isSessionOverride ? theme.warn : theme.accent)(clipText(row.displayValue, Math.max(8, valMaxW - 5)))} ${theme.muted('[t]')}`;
    case 'url':
      return row.value
        ? theme.accent2(clipText(row.displayValue, Math.max(8, valMaxW)))
        : theme.muted('Default (GitHub)');
    case 'pin-picker':
      return Object.keys(row.value || {}).length > 0
        ? `${theme.accent2(row.displayValue)} ${theme.muted(g.arrowR)}`
        : `${theme.muted('None')} ${theme.muted(g.arrowR)}`;
    case 'ignore-picker':
      return Array.isArray(row.value) && row.value.length > 0
        ? `${theme.warn(row.displayValue)} ${theme.muted(g.arrowR)}`
        : `${theme.muted('None')} ${theme.muted(g.arrowR)}`;
    case 'action':
      return `${theme.accent2(row.displayValue)} ${theme.muted(g.arrowR)}`;
    case 'config-file': {
      const count = Array.isArray(row.value) ? row.value.length : Object.keys(row.value || {}).length;
      const badge = count > 0 ? theme.accent2(row.displayValue) : theme.muted(row.displayValue);
      return `${badge} ${theme.muted(`${g.sep} [o] reveal`)}`;
    }
    case 'clear-local-data':
      return `${theme.warn(`${icons.warn} ${row.displayValue}`)}`;
    case 'reset':
      return `${theme.err(`${icons.warn} ${row.displayValue}`)} ${theme.muted('[R]')}`;
    default:
      return theme.subtle(clipText(String(row.displayValue || ''), valMaxW));
  }
}

function formatSearchHeader(sm, innerW, matchCount, cfgPath, g) {
  const rawQuery = sanitizeText(sm.searchQuery || '');
  const prompt = ` ${theme.accent('/')} `;
  if (sm.searchMode) {
    const suffix = theme.muted(`  (Esc clear ${g.sep} Enter items)`);
    const suffixW = innerW >= 54 ? visibleLength(suffix) : 0;
    const avail = Math.max(6, innerW - visibleLength(prompt) - visibleLength(g.cursor) - suffixW - 1);
    let shown = rawQuery;
    if (visibleLength(shown) > avail) {
      const graphemes = Array.from(segmentGraphemes(shown));
      let tail = '';
      for (let i = graphemes.length - 1; i >= 0; i--) {
        const next = graphemes[i] + tail;
        if (visibleLength(g.ellipsis + next) > avail) break;
        tail = next;
      }
      shown = g.ellipsis + tail;
    }
    const left = shown
      ? `${prompt}${c.bold(theme.text(shown))}${theme.accent(g.cursor)}`
      : `${prompt}${theme.accent(g.cursor)}${theme.muted(' Type to search all settings...')}`;
    return clipText(suffixW > 0 ? padCell(left, innerW - suffixW) + suffix : left, innerW);
  }
  if (rawQuery.trim()) {
    const badge = matchCount === 1 ? '1 match' : `${matchCount} matches`;
    const line = `${prompt}${c.bold(theme.text(rawQuery))}  ${theme.accent2(badge)} ${theme.muted(`${g.sep} Esc clear`)}`;
    return clipText(line, innerW);
  }
  const rightMeta =
    innerW >= 68
      ? `${theme.subtle(`Instant save ${g.sep}`)} ${theme.muted(cfgPath)}`
      : theme.subtle('Instant save');
  const leftHint = `${prompt}${theme.muted('Search preferences (press /)')}`;
  const leftW = visibleLength(leftHint);
  const rightW = visibleLength(rightMeta);
  if (leftW + rightW + 2 <= innerW) {
    return leftHint + ' '.repeat(innerW - leftW - rightW - 1) + rightMeta + ' ';
  }
  return clipText(leftHint, innerW);
}

function formatPaneHeaderRule(label, width, active) {
  const w = Math.max(4, width);
  const ruleCol = active ? theme.borderFocus : theme.border;
  const text = clipText(label, Math.max(1, w - 4));
  const styled = active ? c.bold(theme.accent(text)) : theme.muted(text);
  const textW = visibleLength(styled);
  const lead = ruleCol(BOX.h);
  const trailW = Math.max(0, w - 1 - 1 - textW - 1);
  const trail = trailW > 0 ? ruleCol(BOX.h.repeat(trailW)) : '';
  return padCell(`${lead} ${styled} ${trail}`, w);
}

function formatControlRow(row, isSel, isItemsFocused, paneW, showCatTag, g, searchQuery = '') {
  const prefix = isSel && isItemsFocused ? theme.accent(` ${icons.pointer} `) : '   ';
  const modMark = row.modified ? `${theme.accent(g.dot)} ` : '  ';
  const prefixW = visibleLength(prefix) + visibleLength(modMark);
  if (row.kind === 'shortcut') {
    const line = prefix + modMark + shortcutCells(row, paneW - prefixW);
    return isSel && isItemsFocused ? paintSelectedRow(line, paneW) : padCell(line, paneW);
  }
  const catShort = showCatTag ? CATEGORY_MAP.get(row.categoryId)?.shortLabel || '' : '';
  const catTag = catShort ? theme.muted(`[${catShort}] `) : '';
  const catTagW = visibleLength(catTag);

  const usableW = Math.max(10, paneW - prefixW);
  const labelW = Math.min(28, Math.max(12, Math.floor(usableW * 0.54)));
  const valMaxW = Math.max(8, usableW - labelW);

  const labelBudget = Math.max(6, labelW - catTagW - 1);
  const rawLabel = clipText(row.label, labelBudget);
  const baseStyle =
    row.kind === 'reset'
      ? isSel && isItemsFocused
        ? (s) => c.bold(theme.err(s))
        : theme.err
      : row.kind === 'clear-local-data'
        ? isSel && isItemsFocused
          ? (s) => c.bold(theme.warn(s))
          : theme.warn
        : row.kind === 'locked'
          ? theme.muted
          : isSel && isItemsFocused
            ? (s) => c.bold(theme.text(s))
            : theme.text;
  const trimmedQuery = typeof searchQuery === 'string' ? searchQuery.trim() : '';
  const matchPositions = trimmedQuery ? findSubstringMatchPositions(rawLabel, trimmedQuery) : [];
  const labelStyled =
    matchPositions.length > 0
      ? highlightMatchedText(rawLabel, matchPositions, { baseStyle })
      : baseStyle(rawLabel);

  const valStyled = formatMainValue(row, valMaxW, g);
  const line = clipText(prefix + modMark + padCell(catTag + labelStyled, labelW) + valStyled, paneW);
  return isSel && isItemsFocused ? paintSelectedRow(line, paneW) : padCell(line, paneW);
}

function buildFooterLine(innerW, sm, g) {
  if (sm.searchMode) {
    return buildModalFooter(
      [` ${theme.keyCap(g.arrowsUD)} ${theme.subtle('Move')}  ${theme.keyCap('Enter')} ${theme.ok('Select')}  ${theme.keyCap('Ctrl+U')} ${theme.subtle('Clear')}  ${theme.keyCap('Esc')} ${theme.subtle('Exit search')}`],
      innerW,
      clipText
    );
  }
  return buildModalFooter(
    [
      ` ${theme.keyCap(g.arrowsUD)} ${theme.subtle('Move')}  ${theme.keyCap(`${g.arrowsLR}/Enter`)} ${theme.ok('Change')}  ${theme.keyCap('/')} ${theme.subtle('Search')}  ${theme.keyCap('Backspace')} ${theme.warn('Reset')}  ${theme.keyCap('Tab')} ${theme.subtle('Pane')}  ${theme.keyCap('Esc')} ${theme.subtle('Close')}`,
      ` ${theme.keyCap(g.arrowsLR)}/${theme.keyCap('Enter')} ${theme.ok('Edit')}  ${theme.keyCap('/')} ${theme.subtle('Search')}  ${theme.keyCap('Bksp')} ${theme.warn('Reset')}  ${theme.keyCap('[/]')} ${theme.subtle('Cat')}  ${theme.keyCap('Esc')} ${theme.subtle('Close')}`,
      ` ${theme.keyCap('Enter')} ${theme.ok('Edit')}  ${theme.keyCap('/')} ${theme.subtle('Find')}  ${theme.keyCap('[/]')} ${theme.subtle('Cat')}  ${theme.keyCap('Esc')} ${theme.subtle('Close')}`,
    ],
    innerW,
    clipText
  );
}

function appendNarrowCategoryBar(content, narrowCategoryPills, sm, { innerW, isSearching, visibleRows, activeCatIdx, modifiedByCat, g }) {
  // Collapsed compact category bar for narrow viewports (W < 76)
  if (isSearching) {
    content.push(
      clipText(
        ` ${theme.accent2(`Search: "${sanitizeText(sm.searchQuery.trim())}"`)} ${theme.muted(`${g.sep} ${visibleRows.length} match${visibleRows.length === 1 ? '' : 'es'}`)}`,
        innerW
      )
    );
    return;
  }
  let curOff = 1; // leading space in `' ' + pills`
  const renderedPills = [];
  for (let idx = 0; idx < SETTINGS_CATEGORIES.length; idx++) {
    const cat = SETTINGS_CATEGORIES[idx];
    const modDot = modifiedByCat.get(cat.id) ? g.dot : '';
    const txt = `${cat.shortLabel}${modDot}`;
    const pill = idx === activeCatIdx ? theme.tabActive(` ${txt} `) : theme.muted(` ${txt} `);
    const pw = visibleLength(pill);
    if (curOff < innerW) {
      narrowCategoryPills.push({
        idx,
        rowOffset: 2, // 0=top border, 1=search bar, 2=pills row
        start: 1 + curOff,
        end: Math.min(innerW, 1 + curOff + pw - 1),
      });
    }
    renderedPills.push(pill);
    curOff += pw + 1;
  }
  content.push(clipText(' ' + renderedPills.join(' '), innerW));
}

function appendTwoPaneBody(content, sm, { innerW, bodyH, isItemsFocused, isSearching, activeCat, activeCatIdx, modifiedByCat, visibleRows, slice, win, searchQuery, g }) {
  const catW = settingsCategoryWidth(innerW);
  const rightW = Math.max(20, innerW - catW - 1);
  const isCatFocused = !isItemsFocused;
  const teeDown = BOX.teeDown;
  const divider = isCatFocused ? theme.accent(BOX.v) : theme.border(BOX.v);
  const leftHeader = formatPaneHeaderRule('Categories', catW, isCatFocused);
  const rightHeaderLabel = isSearching ? 'Search Results' : activeCat.label;
  const rightHeader = formatPaneHeaderRule(rightHeaderLabel, rightW, isItemsFocused);
  const junction = isCatFocused ? theme.accent(teeDown) : theme.border(teeDown);
  content.push(clipText(leftHeader + junction + rightHeader, innerW));

  const leftLines = [];
  for (let i = 0; i < bodyH; i++) {
    const cat = SETTINGS_CATEGORIES[i];
    if (!cat) {
      leftLines.push(' '.repeat(catW) + divider);
      continue;
    }
    const isCatActive = !isSearching && i === activeCatIdx;
    const catFocused = isCatActive && isCatFocused;
    const catMod = modifiedByCat.get(cat.id) ? theme.accent(` ${g.dot}`) : '';
    const prefix = isCatActive ? theme.accent(` ${icons.pointer} `) : '   ';
    const labelMax = Math.max(6, catW - 3 - (catMod ? 2 : 0) - 1);
    const rawName = clipText(cat.label, labelMax);
    const styledName = isSearching
      ? theme.muted(rawName)
      : isCatActive
        ? c.bold(theme.accent(rawName))
        : isCatFocused
          ? theme.text(rawName)
          : theme.subtle(rawName);
    const cell = clipText(prefix + styledName + catMod, catW);
    const rendered = catFocused ? paintSelectedRow(cell, catW) : padCell(cell, catW);
    leftLines.push(rendered + divider);
  }

  const rightLines = [];
  if (visibleRows.length === 0) {
    const safeQ = sanitizeText(sm.searchQuery || '');
    rightLines.push(
      padCell(
        clipText(`   ${theme.muted(`No preferences matching "${safeQ}".`)}`, rightW),
        rightW
      )
    );
    if (bodyH >= 2) {
      rightLines.push(
        padCell(clipText(`   ${theme.subtle('Press Esc or Ctrl+U to clear search.')}`, rightW), rightW)
      );
    }
    while (rightLines.length < bodyH) rightLines.push(' '.repeat(rightW));
  } else {
    for (let i = 0; i < slice.length; i++) {
      const idx = win.scrollStart + i;
      const row = slice[i];
      rightLines.push(formatControlRow(row, idx === win.selected, isItemsFocused, rightW, isSearching, g, searchQuery));
    }
    while (rightLines.length < bodyH) rightLines.push(' '.repeat(rightW));
  }

  const merged = joinHorizontal(leftLines, rightLines, 0);
  for (const line of merged) {
    content.push(clipText(line, innerW));
  }
}

function buildMainView(sm, dims, currentThemeName) {
  const { boxW, innerW, maxBoxH, maxInnerH } = dims;
  const g = getGlyphs();
  const allRows = getSettingsRows(sm, currentThemeName);
  const visibleRows = getVisibleSettingsRows(sm, currentThemeName, allRows);
  const cfgPath = sanitizeText(getConfigPath());
  const activeCatIdx = getClampedCategoryIdx(sm);
  const activeCat = SETTINGS_CATEGORIES[activeCatIdx] || SETTINGS_CATEGORIES[0];
  const isSearching = Boolean(typeof sm.searchQuery === 'string' && sm.searchQuery.trim());
  const { isTwoPane, showHintLine, bodyH } = getMainBodyLayout(dims, visibleRows.length);
  const isItemsFocused = !isTwoPane || isSearching || sm.focusPane !== 'categories';

  const modifiedByCat = new Map();
  let totalModified = 0;
  for (const r of allRows) {
    if (r.modified) {
      totalModified++;
      modifiedByCat.set(r.categoryId, (modifiedByCat.get(r.categoryId) || 0) + 1);
    }
  }

  const win = computeScrollWindow(sm.selected, visibleRows.length, bodyH, sm.scrollStart);
  const slice = visibleRows.slice(win.scrollStart, win.scrollStart + win.visibleCount);
  const activeRow = visibleRows[win.selected] || null;

  const content = [formatSearchHeader(sm, innerW, visibleRows.length, cfgPath, g)];
  const narrowCategoryPills = [];

  if (!isTwoPane) {
    appendNarrowCategoryBar(content, narrowCategoryPills, sm, {
      innerW, isSearching, visibleRows, activeCatIdx, modifiedByCat, g,
    });
  }

  const searchQuery = isSearching ? sm.searchQuery.trim() : '';

  if (isTwoPane) {
    appendTwoPaneBody(content, sm, {
      innerW, bodyH, isItemsFocused, isSearching, activeCat, activeCatIdx,
      modifiedByCat, visibleRows, slice, win, searchQuery, g,
    });
  } else {
    content.push(ruleLine(innerW));
    if (visibleRows.length === 0) {
      const safeQ = sanitizeText(sm.searchQuery || '');
      content.push(clipText(`   ${theme.muted(`No preferences matching "${safeQ}".`)}`, innerW));
    } else {
      for (let i = 0; i < slice.length; i++) {
        const idx = win.scrollStart + i;
        const row = slice[i];
        content.push(formatControlRow(row, idx === win.selected, true, innerW, isSearching, g, searchQuery));
      }
    }
  }

  content.push(ruleLine(innerW));
  if (showHintLine) {
    const hintText = !isItemsFocused && !isSearching
      ? `${activeCat.label}: ${activeCat.hint}`
      : activeRow
        ? isSearching
          ? `[${activeRow.section}] ${activeRow.hint}`
          : activeRow.hint
        : 'Type to search across all categories, or Esc to clear.';
    content.push(' ' + clipText(theme.subtle(hintText), Math.max(1, innerW - 2)));
  }
  content.push(!sm.searchMode && activeRow?.categoryId === 'shortcuts' && isItemsFocused
    ? shortcutFooter(sm, innerW, activeRow) : buildFooterLine(innerW, sm, g));

  const clipped = content.slice(0, maxInnerH);
  const posText = visibleRows.length > 0 ? `${win.selected + 1}/${visibleRows.length}` : '0/0';
  const modText = totalModified > 0 ? `${totalModified} modified ${g.sep} ` : '';
  const rightTitle = theme.muted(`${modText}${posText}`);

  const scrollbar =
    visibleRows.length > bodyH
      ? { offset: win.scrollStart, visible: bodyH, total: visibleRows.length }
      : null;

  return makeModalResult({
    lines: renderBox({
      title: c.bold(theme.accent('Preferences')),
      rightTitle,
      width: boxW,
      height: Math.min(maxBoxH, clipped.length + 2),
      content: clipped,
      focused: true,
      scrollbar,
    }),
    scrollStart: win.scrollStart,
    visibleCount: win.visibleCount,
    firstItemOffset: isTwoPane ? 3 : 4,
    narrowCategoryPills,
  });
}

/**
 * Pure renderer for the categorized [,] Preferences modal across all modes.
 * Strictly bounded to totalW x totalH, NO_COLOR-safe, and ASCII-safe.
 */
export function buildSettingsModal(sm, totalW, totalH, currentThemeName) {
  const state = sm || createSettingsModalState(DEFAULT_CONFIG, []);
  const isMain = !state.mode || state.mode === 'main' || state.mode === 'shortcut';
  const dims = getBoxDimensions(totalW, totalH, isMain);

  switch (state.mode) {
    case 'edit-url':
      return buildEditUrlView(state, dims);
    case 'pick-pin':
      return buildPinPickerView(state, dims);
    case 'pick-ignore':
      return buildIgnorePickerView(state, dims);
    case 'confirm-reset':
      return buildConfirmResetView(state, dims);
    case 'confirm-clear-data':
      return buildConfirmClearDataView(state, dims);
    case 'main':
    default:
      return buildMainView(state, dims, currentThemeName);
  }
}
