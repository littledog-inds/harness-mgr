import { IS_WIN } from '../platform.js';
import { formatSkillVersionTag, resolveSkillDuplicateStatus } from './ecosystem.js';
import {
  c,
  theme,
  BOX,
  padRight,
  truncateVisible,
  visibleLength,
  stripAnsi,
  paintSelectedRow,
  wrapText,
  renderBox,
  highlightMatchedText,
  sanitizeText,
  statusBadge,
  icons,
  getIconMode,
} from '../ansi.js';
import {
  applyDiscoverCategoryLimit,
  formatWorksWith,
  collectInstalledCompatIds,
  getSubCategoriesForKind,
  getSubCategoryMeta,
  filterDiscoverBySubCategory,
} from '../discover.js';
import { formatStars } from '../versions.js';
import { formatRelativeAge, getWslHarnessStatus } from '../wsl.js';
import { formatBytes } from '../updater.js';
import { formatDiskFootprint } from '../sessions.js';
import {
  ALL_TABS,
  TAB_FILTERS,
  TAB_SORTS,
  TAB_BY_ID,
  getOrderedTabFilters,
  getCanonicalTabIndex,
  getEffectiveUi,
  clampTabIndex,
  getTabId,
  isDiscoverBreakdownEnabled,
  getActiveDiscoverSubCategory,
  getSpinnerGlyph,
  getTopActiveModal,
  batchKeyForItem,
  isBatchSelectableItem,
} from './state.js';
import {
  hasSkillDoctorDiagnostic,
  canDiffModalOpenDoctor,
  canTextModalOpenDoctor,
  resolveSkillCopyVersionInfo,
  compactDisplayPath,
  getDiscoverWslInstallCmd,
  getWslFlatRows,
  getSelectedBatchItems,
  getScopedUpdateTargets,
  formatLatestDisplay,
  resolveStatusBadgeKey,
  applyTabCategoryFilter,
  getUnfilteredRawForTab,
  shouldGroupDiscoverBySubCategory,
  getListForTab,
} from './lists.js';

export function buildWindowedPillBar({ items, activeIndex = -1, manualOffset = null, maxWidth, startCol, isAscii = false }) {
  const list = Array.isArray(items) ? items : [];
  const n = list.length;
  const budget = Math.max(4, Math.floor(Number(maxWidth) || 0));
  if (n === 0) return { text: '', visibleItems: [], arrows: [] };

  const totalAllWidth = list.reduce((sum, it, idx) => sum + it.width + (idx > 0 ? 1 : 0), 0);
  if (totalAllWidth <= budget) {
    const parts = [];
    const visibleItems = [];
    let curCol = startCol;
    for (const it of list) {
      parts.push(it.rendered);
      visibleItems.push({ item: it, startCol: curCol, endCol: curCol + it.width - 1 });
      curCol += it.width + 1;
    }
    return { text: parts.join(' '), visibleItems, arrows: [] };
  }

  const leftGlyph = isAscii ? '<' : '‹';
  const rightGlyph = isAscii ? '>' : '›';
  const leftRendered = theme.accent(leftGlyph);
  const rightRendered = theme.accent(rightGlyph);
  const leftW = visibleLength(leftGlyph);
  const rightW = visibleLength(rightGlyph);
  const leftOverhead = leftW + 1;
  const rightOverhead = rightW + 1;

  const spanWidth = (s, e) => {
    let w = 0;
    for (let i = s; i < e; i++) {
      w += list[i].width + (i > s ? 1 : 0);
    }
    return w;
  };

  const fitFromStart = (s) => {
    const lOh = s > 0 ? leftOverhead : 0;
    if (lOh + spanWidth(s, n) <= budget) return n;
    const avail = Math.max(1, budget - lOh - rightOverhead);
    let used = 0;
    let end = s;
    while (end < n) {
      const add = list[end].width + (end > s ? 1 : 0);
      if (used + add > avail && end > s) break;
      used += add;
      end += 1;
    }
    return Math.max(s + 1, end);
  };

  // Compute smallest start index whose tail [s..n) fits with a left arrow and no right arrow
  const tailAvail = Math.max(1, budget - leftOverhead);
  let tailUsed = 0;
  let maxScrollStart = n - 1;
  for (let i = n - 1; i >= 0; i--) {
    const add = list[i].width + (i < n - 1 ? 1 : 0);
    if (tailUsed + add > tailAvail && i < n - 1) break;
    tailUsed += add;
    maxScrollStart = i;
  }

  let start = 0;
  let end = fitFromStart(0);
  if (typeof manualOffset === 'number' && Number.isFinite(manualOffset) && manualOffset >= 0) {
    start = Math.max(0, Math.min(Math.floor(manualOffset), maxScrollStart));
    end = fitFromStart(start);
  } else if (activeIndex >= 0 && activeIndex < n && activeIndex >= end) {
    if (activeIndex >= maxScrollStart) {
      start = maxScrollStart;
      end = n;
    } else {
      const midAvail = Math.max(1, budget - leftOverhead - rightOverhead);
      let used = 0;
      let cand = activeIndex;
      for (let i = activeIndex; i >= 0; i--) {
        const add = list[i].width + (i < activeIndex ? 1 : 0);
        if (used + add > midAvail && i < activeIndex) break;
        used += add;
        cand = i;
      }
      start = Math.min(cand, maxScrollStart);
      end = fitFromStart(start);
      if (activeIndex >= end) {
        start = activeIndex;
        end = Math.min(n, activeIndex + 1);
      }
    }
  }

  const parts = [];
  const visibleItems = [];
  const arrows = [];
  const maxEndCol = startCol + budget - 1;
  let curCol = startCol;

  if (start > 0) {
    let prevOffset = 0;
    if (start > 1) {
      const rightOnlyAvail = Math.max(1, budget - rightOverhead);
      if (spanWidth(0, start) <= rightOnlyAvail) {
        prevOffset = 0;
      } else {
        const pageAvail = Math.max(1, budget - leftOverhead - rightOverhead);
        let used = 0;
        let cand = start - 1;
        for (let i = start - 1; i >= 0; i--) {
          const add = list[i].width + (i < start - 1 ? 1 : 0);
          if (used + add > pageAvail && i < start - 1) break;
          used += add;
          cand = i;
        }
        prevOffset = Math.max(0, Math.min(cand, start - 1));
      }
    }
    parts.push(leftRendered);
    arrows.push({
      dir: 'left',
      startCol: curCol,
      endCol: Math.min(maxEndCol, curCol + leftW - 1),
      targetOffset: prevOffset,
    });
    curCol += leftW + 1;
  }

  for (let i = start; i < end; i++) {
    const it = list[i];
    parts.push(it.rendered);
    if (curCol <= maxEndCol) {
      visibleItems.push({
        item: it,
        startCol: curCol,
        endCol: Math.min(maxEndCol, curCol + it.width - 1),
      });
    }
    curCol += it.width + 1;
  }

  if (end < n) {
    const nextOffset = Math.max(start + 1, Math.min(end, maxScrollStart));
    parts.push(rightRendered);
    if (curCol <= maxEndCol) {
      arrows.push({
        dir: 'right',
        startCol: curCol,
        endCol: Math.min(maxEndCol, curCol + rightW - 1),
        targetOffset: nextOffset,
      });
    }
  }

  return { text: truncateVisible(parts.join(' '), budget), visibleItems, arrows };
}

function appendArchNoteLines(content, item, innerW) {
  if (!item?.archMismatch || !item?.archNote) return;
  const safeNote = sanitizeText(String(item.archNote)).trim();
  if (!safeNote) return;
  const noteStyle = item.archStatus === 'incompatible' ? theme.err : theme.warn;
  for (const line of wrapText(safeNote, Math.max(8, innerW - 3))) {
    content.push('  ' + noteStyle(line));
  }
}

export function buildDiscoverCategoryRail(state, width, height, hitMap = null) {
  const innerW = Math.max(12, width - 2);
  const innerH = Math.max(6, height - 2);
  const rawAll = getUnfilteredRawForTab(state, 'discover');
  const limit = state.discoverLimit !== undefined ? state.discoverLimit : 10;
  const filterDefs = TAB_FILTERS.discover;
  const activeFilter = state.tabFilter?.discover || 'all';
  const breakdownOn = isDiscoverBreakdownEnabled(state);
  const isAscii = getIconMode() === 'ascii';
  const activeSubCat = getActiveDiscoverSubCategory(state, activeFilter);
  const catIcons = {
    all: icons.star,
    hot: icons.ahead,
    new: icons.update,
    cli: icons.cli,
    app: icons.desktop,
    utility: icons.auto,
    mcp: icons.tabEcosystem || icons.cli,
    skill: icons.star,
    lsp: icons.brand,
  };

  if (hitMap) {
    hitMap.filterPills = [];
    hitMap.filterPillArrows = [];
    hitMap.subCategoryPills = [];
    hitMap.subCategoryArrows = [];
    hitMap.skillCategoryPills = [];
    hitMap.skillCategoryArrows = [];
    hitMap.discoverHideBtn = null;
    hitMap.discoverLimitBtn = null;
  }

  const footerRows = 3;
  const maxBodyRows = Math.max(0, innerH - footerRows);
  const baseTopRows = filterDefs.length + 1; // 9 filters + 1 divider
  const content = [];
  for (let i = 0; i < filterDefs.length; i++) {
    const f = filterDefs[i];
    if (f.id === 'cli') {
      content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
    }
    const subCats = breakdownOn ? getSubCategoriesForKind(f.id) : [];
    const isExpandable = subCats.length > 0;
    const isAct = f.id === activeFilter;
    const isExpanded = isExpandable && isAct;
    const cnt = applyDiscoverCategoryLimit(applyTabCategoryFilter('discover', rawAll, f.id), limit).length;
    const chevron = isExpanded ? (isAscii ? 'v ' : '▾ ') : (isAscii ? '> ' : '▸ ');
    const prefix = isExpandable
      ? isAct
        ? theme.accent(chevron)
        : theme.muted(chevron)
      : isAct
        ? theme.accent(`${icons.pointer} `)
        : '  ';
    const ic = catIcons[f.id] ? `${catIcons[f.id]} ` : '';
    const cntStr = isAct ? c.bold(theme.accent(String(cnt))) : theme.muted(String(cnt));
    const cntW = visibleLength(cntStr);
    const rawLeft = prefix + (isAct ? c.bold(theme.accent(ic + f.label)) : theme.subtle(ic + f.label));
    const rawLeftW = visibleLength(rawLeft);
    // Keep 1 trailing space when label + count comfortably fit; drop trailing space first before truncating label
    const trailingPad = rawLeftW + 1 + cntW + 1 <= innerW ? ' ' : '';
    const maxLeftW = Math.max(4, innerW - cntW - 1 - trailingPad.length);
    const leftTxt = truncateVisible(rawLeft, maxLeftW);
    const gap = Math.max(1, innerW - visibleLength(leftTxt) - cntW - trailingPad.length);
    const line = leftTxt + ' '.repeat(gap) + cntStr + trailingPad;
    const rowIdx = 4 + content.length; // Row 1 chrome, Row 2 tabs, Row 3 top border, Row 4+ content
    if (hitMap) {
      hitMap.filterPills.push({
        tabId: 'discover',
        filterId: f.id,
        row: rowIdx,
        startCol: 2,
        endCol: width - 1,
      });
    }
    const highlightParent = isAct && (!isExpanded || activeSubCat === 'all');
    content.push(highlightParent ? paintSelectedRow(line, innerW) : truncateVisible(line, innerW));

    // Contextual accordion: expand ONLY the active type's sub-categories with live counts
    if (isExpanded) {
      const availSubRows = Math.max(0, maxBodyRows - baseTopRows);
      if (availSubRows > 0) {
        const activeTypeRaw = applyTabCategoryFilter('discover', rawAll, f.id);
        let visibleSubs = subCats;
        if (subCats.length > availSubRows) {
          const actSubIdx = Math.max(0, subCats.findIndex((sc) => sc.slug === activeSubCat));
          const subStart = Math.max(
            0,
            Math.min(actSubIdx - Math.floor(availSubRows / 2), subCats.length - availSubRows)
          );
          visibleSubs = subCats.slice(subStart, subStart + availSubRows);
        }
        const indentBase = innerW >= 19 ? '  ' : ' ';
        for (const sc of visibleSubs) {
          // Same per-category cap as the parent row and the result list, so a count never exceeds what a click shows
          const scCnt = applyDiscoverCategoryLimit(filterDiscoverBySubCategory(activeTypeRaw, sc.slug, f.id), limit).length;
          const isSubAct = sc.slug === activeSubCat;
          const subPref = isSubAct
            ? indentBase + theme.accent(`${icons.pointer} `)
            : indentBase + '  ';
          const scCntStr = isSubAct
            ? c.bold(theme.accent(String(scCnt)))
            : scCnt > 0
              ? theme.muted(String(scCnt))
              : theme.border('0');
          const scCntW = visibleLength(scCntStr);
          const scRawLeft =
            subPref +
            (isSubAct
              ? c.bold(theme.accent(sc.shortLabel))
              : scCnt > 0
                ? theme.subtle(sc.shortLabel)
                : theme.muted(sc.shortLabel));
          const scRawLeftW = visibleLength(scRawLeft);
          const scTrailing = scRawLeftW + 1 + scCntW + 1 <= innerW ? ' ' : '';
          const scMaxLeftW = Math.max(4, innerW - scCntW - 1 - scTrailing.length);
          const scLeftTxt = truncateVisible(scRawLeft, scMaxLeftW);
          const scGap = Math.max(1, innerW - visibleLength(scLeftTxt) - scCntW - scTrailing.length);
          const scLine = scLeftTxt + ' '.repeat(scGap) + scCntStr + scTrailing;
          const subRowIdx = 4 + content.length;
          if (hitMap) {
            const hitEntry = {
              typeId: f.id,
              categoryId: sc.slug,
              row: subRowIdx,
              startCol: 2,
              endCol: width - 1,
            };
            hitMap.subCategoryPills.push(hitEntry);
            if (f.id === 'skill') {
              hitMap.skillCategoryPills.push(hitEntry);
            }
          }
          content.push(isSubAct ? paintSelectedRow(scLine, innerW) : truncateVisible(scLine, innerW));
        }
      }
    }
  }

  // Bottom quick controls (Hide installed + Per-category limit)
  if (content.length > maxBodyRows) {
    content.length = maxBodyRows;
  }
  while (content.length < maxBodyRows) content.push('');
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));

  const hideRow = 4 + content.length;
  const hideLbl = state.discoverHideInstalled
    ? ` ${theme.keyCap('H')} ${theme.ok('avail only')}`
    : ` ${theme.keyCap('H')} ${theme.muted('hide inst')}`;
  if (hitMap) hitMap.discoverHideBtn = { row: hideRow, startCol: 2, endCol: width - 1 };
  content.push(truncateVisible(hideLbl, innerW));

  const capVal = state.discoverLimit && state.discoverLimit > 0 ? `top ${state.discoverLimit}` : 'all';
  const limitRow = 4 + content.length;
  const limitLbl = ` ${theme.keyCap('L')} ${theme.accent2(`cap: ${capVal}`)}`;
  if (hitMap) hitMap.discoverLimitBtn = { row: limitRow, startCol: 2, endCol: width - 1 };
  content.push(truncateVisible(limitLbl, innerW));

  return renderBox({ title: theme.subtle('Categories'), width, height, content, focused: false, dimInactive: true });
}

export function buildMasterPanel(state, width, height, hitMap = null, opts = {}) {
  const colOffset = opts.colOffset || 0;
  const skipFilterPills = Boolean(opts.skipFilterPills);
  const skipSubCategoryBar = Boolean(opts.skipSubCategoryBar);
  const innerW = Math.max(10, width - 2);
  const innerH = Math.max(3, height - 2);
  const effectiveUi = getEffectiveUi(state);
  const isCompact = effectiveUi.density === 'compact';
  const safeTab = clampTabIndex(state?.tab, state);
  const tabId = getTabId(safeTab, state);
  const slot = getCanonicalTabIndex(tabId);
  const list = getListForTab(state, tabId);
  const rawSel = state?.selected?.[slot] ?? 0;
  const sel = list.length > 0 ? Math.max(0, Math.min(rawSel, list.length - 1)) : 0;

  const tabMeta = TAB_BY_ID.get(tabId) || ALL_TABS[0];
  const filterBadge = state?.filtering
    ? ` ${theme.accent2(`/${sanitizeText(state.filter || '')}▌`)}`
    : state?.filter
      ? ` ${theme.accent2(`/${sanitizeText(state.filter)}`)}`
      : '';
  const activeFilter = state?.tabFilter?.[tabId] || 'all';
  const discoverBreakdownOn = tabId === 'discover' && isDiscoverBreakdownEnabled(state);
  const activeDiscoverSubCat = tabId === 'discover' ? getActiveDiscoverSubCategory(state, activeFilter) : 'all';
  const activeSubMeta =
    tabId === 'discover' && activeDiscoverSubCat !== 'all'
      ? getSubCategoryMeta(activeFilter, activeDiscoverSubCat)
      : null;
  const activeCatLabel =
    tabId === 'discover' && skipFilterPills
      ? ` · ${(TAB_FILTERS.discover.find((f) => f.id === activeFilter) || { label: 'All' }).label}${activeSubMeta ? ` · ${activeSubMeta.shortLabel}` : ''}`
      : tabId === 'installed' && activeFilter === 'wsl'
        ? ' · WSL'
        : '';
  const title = c.bold(theme.accent(tabMeta.label + activeCatLabel)) + filterBadge;
  const isAscii = getIconMode() === 'ascii';
  const searchQuery = String(state?.filter || '').trim();
  const formatMatchedName = (rawName, maxW, baseStyle) => {
    const trimmed = stripAnsi(truncateVisible(sanitizeText(rawName || ''), Math.max(1, maxW)));
    return searchQuery ? highlightMatchedText(trimmed, searchQuery, { baseStyle }) : baseStyle(trimmed);
  };
  const padCol = (str, colW) => padRight(truncateVisible(str, Math.max(1, colW - 1)), colW);
  const tabBatchCount =
    tabId === 'installed' || tabId === 'discover' ? getSelectedBatchItems(state, tabId).length : 0;
  const showBatchCheckboxes =
    ((tabId === 'installed' && activeFilter !== 'wsl') || tabId === 'discover') && tabBatchCount > 0;
  const formatCheckbox = (rowItem) => {
    if (!showBatchCheckboxes) return '';
    if (!isBatchSelectableItem(tabId, rowItem)) return '    ';
    const key = batchKeyForItem(tabId, rowItem);
    const checked = Boolean(key && state.batchSelected.has(key));
    if (checked) {
      const mark = isAscii ? '*' : icons.check;
      return theme.ok(`[${mark}] `);
    }
    return theme.muted('[ ] ');
  };
  const selChip =
    tabBatchCount > 0 ? `${theme.ok(`${tabBatchCount} selected`)}${theme.muted(isAscii ? ' | ' : ' · ')}` : '';
  const rightTitle = selChip + (list.length > 0 ? theme.muted(`${sel + 1}/${list.length}`) : theme.muted('0'));

  const content = [];

  if (state?.loading) {
    content.push('');
    const sp = theme.accent(getSpinnerGlyph(state, effectiveUi));
    content.push(`  ${sp} ${theme.subtle(sanitizeText(state.statusMessage || 'Scanning harnesses…'))}`);
    return renderBox({ title, rightTitle, width, height, content, focused: true });
  }

  // Universal Filter Pills + Sort toolbar (Row 4 on every tab!) + optional Narrow Sub-Category Pill Bar (Row 5) + Table header [+ hairline]
  const activeSubCats = tabId === 'discover' && discoverBreakdownOn ? getSubCategoriesForKind(activeFilter) : [];
  const showSubBar = tabId === 'discover' && !skipSubCategoryBar && activeSubCats.length > 0;
  const headerChromeRows = (isCompact ? 2 : 3) + (showSubBar ? 1 : 0);
  const firstDataRow = (isCompact ? 6 : 7) + (showSubBar ? 1 : 0);
  const rowCap = Math.max(1, innerH - headerChromeRows);

  const useDiscoverGroupDividers = tabId === 'discover' && list.length > 0 && shouldGroupDiscoverBySubCategory(state);
  let discoverDisplayRows = null;
  if (useDiscoverGroupDividers) {
    discoverDisplayRows = [];
    const labelBySlug = new Map(activeSubCats.map((sc) => /** @type {[string, string]} */ ([sc.slug, sc.label])));
    const countBySlug = new Map();
    for (const it of list) {
      const slug = it?.subCategory || (it?.discoverKind === 'skill' ? it?.skillCategory : null) || '__other__';
      countBySlug.set(slug, (countBySlug.get(slug) || 0) + 1);
    }
    let lastSlug = null;
    for (let idx = 0; idx < list.length; idx++) {
      const it = list[idx];
      const slug = it?.subCategory || (it?.discoverKind === 'skill' ? it?.skillCategory : null) || '__other__';
      if (slug !== lastSlug) {
        lastSlug = slug;
        discoverDisplayRows.push({
          kind: 'divider',
          slug,
          label: labelBySlug.get(slug) || 'Other',
          count: countBySlug.get(slug) || 0,
        });
      }
      discoverDisplayRows.push({ kind: 'item', item: it, itemIdx: idx });
    }
  }

  let scrollStart;
  let visible;
  let totalDisplayRows;
  if (discoverDisplayRows) {
    totalDisplayRows = discoverDisplayRows.length;
    const selDisplayIdx = Math.max(0, discoverDisplayRows.findIndex((r) => r.kind === 'item' && r.itemIdx === sel));
    scrollStart = Math.max(0, Math.min(selDisplayIdx - Math.floor(rowCap / 2), Math.max(0, totalDisplayRows - rowCap)));
    if (selDisplayIdx === 1 && discoverDisplayRows[0]?.kind === 'divider' && scrollStart === 1) {
      scrollStart = 0;
    }
    visible = discoverDisplayRows.slice(scrollStart, scrollStart + rowCap);
  } else {
    totalDisplayRows = list.length;
    scrollStart = Math.max(0, Math.min(sel - Math.floor(rowCap / 2), Math.max(0, list.length - rowCap)));
    visible = list.slice(scrollStart, scrollStart + rowCap);
  }

  // Build clickable filter pills + sort pill for current tab
  const rawAll = getUnfilteredRawForTab(state, tabId);
  const filterDefs = getOrderedTabFilters(tabId, state);
  const sortDefs = TAB_SORTS[tabId] || [{ id: 'default', label: 'Default' }];
  const activeSortId = state?.tabSort?.[tabId] || sortDefs[0].id;
  const activeSort = sortDefs.find((s) => s.id === activeSortId) || sortDefs[0];

  const sortPillStr = theme.chip(`↕ ${activeSort.label} [s]`, theme.accent2);
  const sortPillW = visibleLength(sortPillStr);

  if (skipFilterPills) {
    // 3-pane Discover: left rail owns category selection, Row 4 shows active view summary + clickable Sort chip
    const capTxt = state?.discoverLimit > 0 ? `top ${state.discoverLimit}/cat` : 'unlimited';
    const hideTxt = state?.discoverHideInstalled ? ' · avail only' : '';
    const leftSummary = ` ${theme.muted(`${list.length} item${list.length === 1 ? '' : 's'} · ${capTxt}${hideTxt}`)}`;
    const toolGap = Math.max(1, innerW - visibleLength(leftSummary) - sortPillW - 1);
    content.push(truncateVisible(leftSummary, Math.max(4, innerW - sortPillW - 2)) + ' '.repeat(toolGap) + sortPillStr + ' ');
    if (hitMap) hitMap.sortPill = null;
  } else {
    const maxPillsW = Math.max(10, innerW - sortPillW - 3);
    if (hitMap) {
      hitMap.filterPills = [];
      hitMap.filterPillArrows = [];
      hitMap.sortPill = null;
    }
    const discoverLimit = state?.discoverLimit !== undefined ? state.discoverLimit : 10;
    const shortInstalledLabels = {
      all: 'All',
      cli: 'CLI',
      app: 'App',
      utility: 'Util',
      mcp: 'MCP',
      skill: 'Skl',
      lsp: 'LSP',
      updates: 'Upd',
      issues: 'Iss',
      wsl: 'WSL',
    };
    const wslAvailable = Boolean(IS_WIN && state?.wslInfo?.available);
    const runningWslCount = wslAvailable
      ? (state?.wslInfo?.distros || []).filter((d) => d.state === 'Running').length
      : 0;
    const pillEntries = filterDefs.map((f) => {
      let cnt;
      if (tabId === 'installed' && f.id === 'wsl') {
        cnt = getWslFlatRows(state).length;
      } else {
        const catItems = applyTabCategoryFilter(tabId, rawAll, f.id);
        cnt = tabId === 'discover' ? applyDiscoverCategoryLimit(catItems, discoverLimit).length : catItems.length;
      }
      return { f, cnt };
    });
    const renderEntryPill = (f, cnt, useShort, omitInactive) => {
      const baseLbl = useShort ? shortInstalledLabels[f.id] || f.label : f.label;
      const labelText = omitInactive && f.id !== activeFilter && f.id !== 'all' ? baseLbl : `${baseLbl} ${cnt}`;
      if (f.id === activeFilter) return theme.tabActive(` ${labelText} `);
      if (tabId === 'installed' && f.id === 'wsl' && wslAvailable) {
        return theme.chip(labelText, runningWslCount > 0 ? theme.ok : theme.info);
      }
      return theme.chip(labelText, theme.subtle);
    };
    const measureTotal = (entries, useShort, omitInactiveCounts = false) => {
      let total = 0;
      for (let idx = 0; idx < entries.length; idx++) {
        const { f, cnt } = entries[idx];
        const rendered = renderEntryPill(f, cnt, useShort, omitInactiveCounts);
        total += visibleLength(rendered) + (idx > 0 ? 1 : 0);
      }
      return total;
    };
    let useShortLabels = false;
    let omitInactiveCounts = false;
    let displayEntries = pillEntries;
    if (tabId === 'installed' && measureTotal(pillEntries, false, false) > maxPillsW) {
      useShortLabels = true;
      if (measureTotal(pillEntries, true, false) > maxPillsW) {
        const alwaysKeep = new Set(['all', 'cli', 'app', activeFilter]);
        if (wslAvailable) alwaysKeep.add('wsl');
        displayEntries = pillEntries.filter(({ f, cnt }) => cnt > 0 || alwaysKeep.has(f.id));
        if (measureTotal(displayEntries, true, false) > maxPillsW) {
          omitInactiveCounts = true;
        }
      }
    }
    const preparedPills = displayEntries.map(({ f, cnt }) => {
      const rendered = renderEntryPill(f, cnt, useShortLabels, omitInactiveCounts);
      return { id: f.id, rendered, width: visibleLength(rendered) };
    });
    const activePillIdx = preparedPills.findIndex((p) => p.id === activeFilter);
    const scrollEntry = state?.tabFilterScroll?.[tabId];
    const manualOffset =
      scrollEntry && typeof scrollEntry === 'object' && scrollEntry.anchorFilter === activeFilter
        ? scrollEntry.offset
        : null;
    const windowed = buildWindowedPillBar({
      items: preparedPills,
      activeIndex: activePillIdx,
      manualOffset,
      maxWidth: maxPillsW,
      startCol: colOffset + 3,
      isAscii,
    });
    if (hitMap) {
      for (const vp of windowed.visibleItems) {
        hitMap.filterPills.push({
          tabId,
          filterId: vp.item.id,
          row: 4,
          startCol: vp.startCol,
          endCol: vp.endCol,
        });
      }
      for (const arrow of windowed.arrows) {
        hitMap.filterPillArrows.push({
          tabId,
          dir: arrow.dir,
          row: 4,
          startCol: arrow.startCol,
          endCol: arrow.endCol,
          targetOffset: arrow.targetOffset,
          anchorFilter: activeFilter,
        });
      }
    }
    const leftPills = ' ' + windowed.text;
    const toolGap = Math.max(1, innerW - visibleLength(leftPills) - sortPillW - 1);
    content.push(truncateVisible(leftPills, Math.max(4, innerW - sortPillW - 2)) + ' '.repeat(toolGap) + sortPillStr + ' ');
  }

  // Contextual 1-row Sub-Category Pill Bar (Row 5) — shown in Narrow (<100 cols) Discover for any active type with sub-categories
  if (showSubBar) {
    const activeSubCat = activeDiscoverSubCat;
    const allTypeRaw = applyTabCategoryFilter('discover', rawAll, activeFilter);
    const subCats = [{ slug: 'all', shortLabel: 'All' }, ...activeSubCats];
    const hintStr = theme.muted('[c]');
    const hintW = visibleLength(hintStr);
    const maxSubW = Math.max(8, innerW - hintW - 3);
    if (hitMap) {
      hitMap.subCategoryPills = [];
      hitMap.subCategoryArrows = [];
      hitMap.skillCategoryPills = [];
      hitMap.skillCategoryArrows = [];
    }
    const preparedSubPills = subCats.map((sc) => {
      const scSlug = sc.slug;
      const scCnt = scSlug === 'all' ? allTypeRaw.length : filterDiscoverBySubCategory(allTypeRaw, scSlug, activeFilter).length;
      const lbl = `${sc.shortLabel} ${scCnt}`;
      const rendered = scSlug === activeSubCat ? theme.tabActive(` ${lbl} `) : theme.chip(lbl, theme.subtle);
      return { id: scSlug, rendered, width: visibleLength(rendered) };
    });
    const activeSubIdx = preparedSubPills.findIndex((p) => p.id === activeSubCat);
    const subScrollEntry = activeFilter === 'skill' ? (state?.skillCategoryScroll || state?.subCategoryScroll) : state?.subCategoryScroll;
    const subManualOffset =
      subScrollEntry && typeof subScrollEntry === 'object' && subScrollEntry.anchorFilter === activeSubCat
        ? subScrollEntry.offset
        : null;
    const subWindowed = buildWindowedPillBar({
      items: preparedSubPills,
      activeIndex: activeSubIdx,
      manualOffset: subManualOffset,
      maxWidth: maxSubW,
      startCol: colOffset + 3,
      isAscii,
    });
    if (hitMap) {
      for (const vp of subWindowed.visibleItems) {
        const hitEntry = {
          typeId: activeFilter,
          categoryId: vp.item.id,
          row: 5,
          startCol: vp.startCol,
          endCol: vp.endCol,
        };
        hitMap.subCategoryPills.push(hitEntry);
        if (activeFilter === 'skill') {
          hitMap.skillCategoryPills.push(hitEntry);
        }
      }
      for (const arrow of subWindowed.arrows) {
        const arrowEntry = {
          typeId: activeFilter,
          dir: arrow.dir,
          row: 5,
          startCol: arrow.startCol,
          endCol: arrow.endCol,
          targetOffset: arrow.targetOffset,
          anchorFilter: activeSubCat,
        };
        hitMap.subCategoryArrows.push(arrowEntry);
        if (activeFilter === 'skill') {
          hitMap.skillCategoryArrows.push(arrowEntry);
        }
      }
    }
    const leftSub = ' ' + subWindowed.text;
    const subGap = Math.max(1, innerW - visibleLength(leftSub) - hintW - 1);
    content.push(truncateVisible(leftSub, Math.max(4, innerW - hintW - 2)) + ' '.repeat(subGap) + hintStr + ' ');
  } else if (hitMap && !skipSubCategoryBar) {
    hitMap.subCategoryPills = [];
    hitMap.subCategoryArrows = [];
    hitMap.skillCategoryPills = [];
    hitMap.skillCategoryArrows = [];
  }

  if (hitMap) {
    hitMap.sortPill = { tabId, row: 4, startCol: colOffset + Math.max(2, width - sortPillW - 1), endCol: colOffset + width - 1 };
    if (visible.length > 0) {
      // Row 1: chrome, Row 2: tabs, Row 3: top border, Row 4: filter/sort bar, [Row 5: sub-pills], col header, [rule], data rows
      for (let i = 0; i < visible.length; i++) {
        if (discoverDisplayRows) {
          const entry = visible[i];
          if (entry.kind !== 'item') continue;
          hitMap.rows.push({
            idx: entry.itemIdx,
            row: firstDataRow + i,
            startCol: colOffset + 2,
            endCol: colOffset + width - 1,
          });
        } else {
          hitMap.rows.push({
            idx: scrollStart + i,
            row: firstDataRow + i,
            startCol: colOffset + 2,
            endCol: colOffset + width - 1,
          });
        }
      }
    }
  }

  if (tabId === 'installed' && activeFilter === 'wsl') {
    const nameW = Math.min(26, Math.max(18, Math.floor(innerW * 0.34)));
    const stW = 12;
    const verW = 11;

    content.push(
      '  ' +
        padRight(theme.muted('DISTRO / TOOL'), nameW) +
        padRight(theme.muted('STATE / VER'), stW) +
        padRight(theme.muted('WSL / STAT'), verW) +
        theme.muted('DETAIL')
    );
    if (!isCompact) {
      content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
    }

    if (!state?.wslInfo?.available) {
      content.push(`  ${theme.muted(`WSL unavailable: ${sanitizeText(state?.wslInfo?.error || 'not installed')}`)}`);
    } else if (list.length === 0) {
      content.push(`  ${theme.muted(state?.filter ? 'No matching WSL items.' : 'No WSL distributions found.')}`);
    } else {
      for (let i = 0; i < visible.length; i++) {
        const idx = scrollStart + i;
        const row = visible[i];
        const isSel = idx === sel;
        const prefix = isSel ? theme.accent(`${icons.pointer} `) : '  ';
        let line = '';
        if (row.kind === 'distro') {
          const st = row.distro.state === 'Running' ? theme.ok(`${icons.run} run`) : theme.muted(`${icons.stop} stop`);
          let note;
          if (row.scan?.scanned) {
            const age = row.scan.scannedAt ? formatRelativeAge(row.scan.scannedAt) : '';
            const hCount = row.scan.harnesses?.length || 0;
            const lCount = (row.scan.lsps || []).filter((l) => l && (l.installed || l.opencodeConfigured)).length;
            const lspSuffix = lCount > 0 ? `, ${lCount} LSP` : '';
            note = row.scan.cached
              ? `${hCount} CLI${lspSuffix} cached${age ? ` · ${age}` : ''} · [w] rescan`
              : `${hCount} CLI${lspSuffix}${row.distro.state === 'Running' ? ' · [S] stop' : ''}`;
          } else {
            note = row.distro.state === 'Stopped'
              ? 'idle (saves RAM) · [w] scan'
              : '[w] scan · [S] stop';
          }
          line =
            prefix +
            padCol(formatMatchedName(row.distro.name, Math.max(4, nameW - 1), (s) => c.bold(theme.text(s))), nameW) +
            padCol(st, stW) +
            padCol(theme.muted(`WSL${row.distro.version}`), verW) +
            theme.subtle(note);
        } else if (row.kind === 'wsl-lsp') {
          const l = row.lsp || {};
          const treeBranch = isAscii ? '  `- ' : '  └─ ';
          const lspSt = l.opencodeDisabled
            ? theme.muted(`${icons.stop} off`)
            : l.workspaceRelative
              ? theme.info('workspace')
              : l.installed === false
                ? theme.err(`${icons.error} miss`)
                : l.onPath
                  ? theme.ok(`${icons.pathOk} PATH`)
                  : theme.warn(`${icons.pathOff} off`);
          const lspBase = isSel ? (s) => c.bold(theme.text(s)) : (s) => theme.text(s);
          const lspName = `${theme.subtle(treeBranch)}${theme.info('LSP ')}${formatMatchedName(l.name || l.binary || 'LSP', Math.max(4, nameW - 10), lspBase)}`;
          line =
            prefix +
            padCol(lspName, nameW) +
            padCol(theme.subtle(sanitizeText(l.language || 'LSP')), stW) +
            padCol(lspSt, verW) +
            theme.muted(sanitizeText(l.path || (l.workspaceRelative ? 'workspace-relative' : l.opencodeConfigured ? 'opencode config' : '—')));
        } else {
          const h = row.harness;
          const hostMatch = (state?.harnesses || []).find((x) => x.id === h.id);
          const wslSt = getWslHarnessStatus(h, hostMatch);
          const hBase = isSel ? (s) => c.bold(theme.text(s)) : (s) => theme.text(s);
          const treeBranch = isAscii ? '  `- ' : '  └─ ';
          line =
            prefix +
            padCol(theme.subtle(treeBranch) + formatMatchedName(h.name, Math.max(4, nameW - 6), hBase), nameW) +
            padCol(theme.subtle(sanitizeText(h.installedVersion || '—')), stW) +
            padCol(statusBadge(wslSt), verW) +
            theme.muted(sanitizeText(h.activePath || '—'));
        }
        content.push(isSel ? paintSelectedRow(line, innerW) : truncateVisible(line, innerW));
      }
    }
  } else if (tabId === 'installed') {
    const cbW = showBatchCheckboxes ? 4 : 0;
    const showSource = innerW >= (showBatchCheckboxes ? 78 : 74);
    const typeW = 7;
    const verW = 10;
    const latW = 10;
    const stW = 10;
    const nameW = Math.min(20, Math.max(10, innerW - 3 - cbW - typeW - verW - latW - stW - (showSource ? 16 : 0)));
    const srcW = Math.max(6, innerW - 3 - cbW - typeW - nameW - verW - latW - stW);

    content.push(
      '   ' +
        (showBatchCheckboxes ? '    ' : '') +
        padRight(theme.muted('TYPE'), typeW) +
        padRight(theme.muted('NAME'), nameW) +
        padRight(theme.muted('LOCAL'), verW) +
        padRight(theme.muted('LATEST'), latW) +
        padRight(theme.muted('STATUS'), stW) +
        (showSource ? theme.muted('SOURCE') : '')
    );
    if (!isCompact) {
      content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
    }

    if (list.length === 0) {
      content.push(`  ${theme.muted(state?.filter || activeFilter !== 'all' ? 'No matching installed items.' : 'No harnesses detected. Press [2] to browse Discover.')}`);
    } else {
      for (let i = 0; i < visible.length; i++) {
        if (discoverDisplayRows && visible[i].kind === 'divider') {
          const divRow = visible[i];
          const labelTxt = `${divRow.label} (${divRow.count})`;
          const lead = ` ${BOX.h}${BOX.h} `;
          const leadW = visibleLength(lead);
          const maxLabelW = Math.max(4, innerW - leadW - 4);
          const safeLbl = truncateVisible(sanitizeText(labelTxt), maxLabelW);
          const tailLen = Math.max(2, innerW - leadW - visibleLength(safeLbl) - 2);
          const divLine = theme.border(lead) + theme.subtle(safeLbl) + ' ' + theme.border(BOX.h.repeat(tailLen));
          content.push(truncateVisible(divLine, innerW));
          continue;
        }
        const idx = discoverDisplayRows ? visible[i].itemIdx : scrollStart + i;
        const h = discoverDisplayRows ? visible[i].item : visible[i];
        const isSel = idx === sel;
        const prefix = (isSel ? theme.accent(` ${icons.pointer} `) : '   ') + formatCheckbox(h);
        const nameBase = isSel ? (s) => c.bold(theme.text(s)) : (s) => theme.text(s);

        if (h.itemKind === 'app') {
          const typeCol = padCol(theme.ok(`${icons.desktop} APP`), typeW);
          const archTag = h.archMismatch
            ? h.archStatus === 'incompatible'
              ? theme.err(` ${h.arch}!`)
              : theme.warn(` ${h.arch}!`)
            : '';
          const archTagW = visibleLength(archTag);
          const nameCol = padCol(formatMatchedName(h.name, Math.max(2, nameW - 1 - archTagW), nameBase) + archTag, nameW);
          const verCol = padCol(theme.subtle(sanitizeText(h.version || '—')), verW);
          const latCol = padCol(theme.muted(formatLatestDisplay(h)), latW);
          const stCol = padCol(h.runtime?.running ? theme.ok(`${icons.run} run`) : theme.info(`${icons.desktop} app`), stW);
          const linkedNote = h.harnessId ? ` · ${h.harnessId}` : '';
          const srcCol = showSource ? padRight(theme.muted(sanitizeText((h.source || '—') + linkedNote)), srcW) : '';
          const line = prefix + typeCol + nameCol + verCol + latCol + stCol + srcCol;
          content.push(isSel ? paintSelectedRow(line, innerW) : truncateVisible(line, innerW));
        } else if (h.itemKind === 'utility' || h.itemKind === 'mcp' || h.itemKind === 'skill' || h.itemKind === 'lsp') {
          const typeCol = padCol(
            h.itemKind === 'utility'
              ? theme.warn('UTIL')
              : h.itemKind === 'mcp'
                ? theme.accent2('MCP')
                : h.itemKind === 'skill'
                  ? theme.ok('SKL')
                  : theme.info('LSP'),
            typeW
          );
          const nameCol = padCol(formatMatchedName(h.name, Math.max(2, nameW - 1), nameBase), nameW);
          const verCol = padCol(theme.subtle(sanitizeText(h.installedVersion || '—')), verW);
          const latText = h.itemKind === 'utility' ? formatLatestDisplay(h) : '—';
          const latCol = padCol(h.updateStatus === 'outdated' ? theme.warn(latText) : theme.muted(latText), latW);
          const stCol = padCol(
            h.itemKind === 'skill' && h.duplicateStatus === 'override'
              ? theme.accent2('override')
              : h.itemKind === 'skill' && h.duplicateStatus === 'unverified'
                ? theme.warn('unverified')
                : statusBadge(resolveStatusBadgeKey(h)),
            stW
          );
          const srcCol = showSource ? padRight(theme.muted(sanitizeText(h.source || '—')), srcW) : '';
          const line = prefix + typeCol + nameCol + verCol + latCol + stCol + srcCol;
          content.push(isSel ? paintSelectedRow(line, innerW) : truncateVisible(line, innerW));
        } else {
          const typeCol = padCol(
            h.itemKind === 'tui' ? theme.accent(`${icons.cli} TUI`) : theme.accent2(`${icons.cli} CLI`),
            typeW
          );
          const dupTag = h.duplicates?.length ? theme.warn(` +${h.duplicates.length}`) : '';
          const archTag = h.archMismatch
            ? h.archStatus === 'incompatible'
              ? theme.err(` ${h.arch}!`)
              : theme.warn(` ${h.arch}!`)
            : '';
          const tags = dupTag + archTag;
          const tagsW = visibleLength(tags);
          const nameCol = padCol(formatMatchedName(h.name, Math.max(2, nameW - 1 - tagsW), nameBase) + tags, nameW);
          const verCol = padCol(theme.subtle(sanitizeText(h.installedVersion || '—')), verW);
          const latText = formatLatestDisplay(h);
          const latCol = padCol(
            h.updateStatus === 'outdated' ? theme.warn(latText) : theme.muted(latText),
            latW
          );
          const stCol = padCol(statusBadge(h.updateStatus), stW);
          const srcCol = showSource ? padRight(theme.muted(sanitizeText(h.source || '—')), srcW) : '';
          const line = prefix + typeCol + nameCol + verCol + latCol + stCol + srcCol;
          content.push(isSel ? paintSelectedRow(line, innerW) : truncateVisible(line, innerW));
        }
      }
    }
  } else if (tabId === 'discover') {
    const cbW = showBatchCheckboxes ? 4 : 0;
    const showType = activeFilter === 'all' || activeFilter === 'hot' || activeFilter === 'new';
    const typeW = showType ? 6 : 0;
    const starW = innerW >= 46 + cbW ? 9 : 0;
    const viaW = innerW >= 52 + cbW ? 8 : 0;
    const stW = 8;
    const nameW = Math.max(10, innerW - 3 - cbW - typeW - starW - viaW - stW);

    content.push(
      '   ' +
        (showBatchCheckboxes ? '    ' : '') +
        (showType ? padRight(theme.muted('TYPE'), typeW) : '') +
        padRight(theme.muted('NAME'), nameW) +
        (starW ? padRight(theme.muted('STARS'), starW) : '') +
        (viaW ? padRight(theme.muted('VIA'), viaW) : '') +
        theme.muted('STATE')
    );
    if (!isCompact) {
      content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
    }

    if (list.length === 0) {
      content.push(`  ${theme.muted('No matching Discover items.')}`);
    } else {
      for (let i = 0; i < visible.length; i++) {
        if (discoverDisplayRows && visible[i].kind === 'divider') {
          const divRow = visible[i];
          const labelTxt = `${divRow.label} (${divRow.count})`;
          const lead = ` ${BOX.h}${BOX.h} `;
          const leadW = visibleLength(lead);
          const maxLabelW = Math.max(4, innerW - leadW - 4);
          const safeLbl = truncateVisible(sanitizeText(labelTxt), maxLabelW);
          const tailLen = Math.max(2, innerW - leadW - visibleLength(safeLbl) - 2);
          const divLine = theme.border(lead) + theme.subtle(safeLbl) + ' ' + theme.border(BOX.h.repeat(tailLen));
          content.push(truncateVisible(divLine, innerW));
          continue;
        }
        const idx = discoverDisplayRows ? visible[i].itemIdx : scrollStart + i;
        const h = discoverDisplayRows ? visible[i].item : visible[i];
        const isSel = idx === sel;
        const prefix = (isSel ? theme.accent(` ${icons.pointer} `) : '   ') + formatCheckbox(h);
        const kindBadge =
          h.discoverKind === 'app'
            ? theme.ok('APP')
            : h.discoverKind === 'tui'
              ? theme.accent('TUI')
              : h.discoverKind === 'utility'
                ? theme.warn('UTIL')
                : h.discoverKind === 'mcp'
                  ? theme.accent2('MCP')
                  : h.discoverKind === 'skill'
                    ? theme.ok('SKL')
                    : h.discoverKind === 'lsp'
                      ? theme.info('LSP')
                      : theme.accent2('CLI');
        const safeVel = !h.archived && h.isTrending ? sanitizeText(h.velocityLabel || '').trim() : '';
        let badgeStyled = '';
        let badgeLen = 0;
        const maxBadgeBudget = Math.max(0, nameW - 1 - 8);
        if (h.archived === true) {
          const archTxt = ' ARCHIVED';
          const archW = visibleLength(archTxt);
          if (archW <= maxBadgeBudget) {
            badgeStyled = theme.warn(archTxt);
            badgeLen = archW;
          }
        } else {
          const isHmCore = h.discoverKind === 'utility' && h.hmCore === true;
          const coreFull = isHmCore ? ' HM Core' : '';
          const coreShort = isHmCore ? ' CORE' : '';
          let coreTxt = '';
          if (isHmCore) {
            if (visibleLength(coreFull) <= maxBadgeBudget) {
              coreTxt = coreFull;
            } else if (visibleLength(coreShort) <= maxBadgeBudget) {
              coreTxt = coreShort;
            }
          }
          if (coreTxt) {
            badgeStyled += theme.info(coreTxt);
            badgeLen += visibleLength(coreTxt);
          }
          const newTxt = h.isNew ? ' NEW' : '';
          const newW = newTxt ? visibleLength(newTxt) : 0;
          let hotTxt = '';
          if (h.isTrending) {
            const fullHot = safeVel ? ` HOT ${safeVel}` : ' HOT';
            const shortHot = safeVel ? ` ${safeVel}` : ' HOT';
            const fullW = visibleLength(fullHot);
            const shortW = visibleLength(shortHot);
            if (badgeLen + newW + fullW <= Math.max(0, nameW - 1 - 10)) {
              hotTxt = fullHot;
            } else if (badgeLen + newW + shortW <= maxBadgeBudget) {
              hotTxt = shortHot;
            } else if (badgeLen + newW + 4 <= maxBadgeBudget) {
              hotTxt = ' HOT';
            }
          }
          if (newTxt && badgeLen + newW <= maxBadgeBudget) {
            badgeStyled += theme.accent(newTxt);
            badgeLen += newW;
          }
          if (hotTxt && badgeLen + visibleLength(hotTxt) <= maxBadgeBudget) {
            badgeStyled += theme.ok(hotTxt);
            badgeLen += visibleLength(hotTxt);
          }
        }
        const nameMax = Math.max(8, nameW - 1 - badgeLen);
        const nameBase = isSel
          ? (s) => c.bold(theme.text(s))
          : h.archived === true
            ? (s) => theme.muted(s)
            : (s) => theme.text(s);
        const styledName = formatMatchedName(h.name, nameMax, nameBase);
        const nameCell = styledName + badgeStyled;
        const starText = h.stars ? `${icons.star} ${formatStars(h.stars)}` : '—';
        const viaCol = viaW
          ? padRight(truncateVisible(theme.subtle(sanitizeText(h.via || 'web')), viaW - 1), viaW)
          : '';
        const stCol = h.alreadyInstalled
          ? theme.ok(`${icons.check} inst`)
          : h.partialMatch
            ? theme.warn('◐ part')
            : theme.muted('avail');
        const line =
          prefix +
          (showType ? padRight(kindBadge, typeW) : '') +
          padRight(nameCell, nameW) +
          (starW ? padRight(truncateVisible(theme.accent(starText), starW - 1), starW) : '') +
          viaCol +
          stCol;
        content.push(isSel ? paintSelectedRow(line, innerW) : truncateVisible(line, innerW));
      }
    }
  }

  return renderBox({
    title,
    rightTitle,
    width,
    height,
    content,
    focused: true,
    scrollbar: { offset: scrollStart, visible: rowCap, total: totalDisplayRows },
  });
}

export function kvRow(label, value, innerW) {
  const minLabelW = Math.max(10, visibleLength(label) + 1);
  const lbl = padRight(theme.muted(label), minLabelW);
  return ' ' + lbl + truncateVisible(value, Math.max(4, innerW - minLabelW - 2));
}

export function buildInspectorPanel(state, width, height, opts = {}) {
  const isPopup = Boolean(opts?.isPopup);
  const unclipped = Boolean(opts?.unclipped);
  const innerW = Math.max(16, width - 2);
  const effectiveUi = getEffectiveUi(state);
  const isCompact = effectiveUi.density === 'compact';
  const safeTab = clampTabIndex(state?.tab, state);
  const tabId = getTabId(safeTab, state);
  const slot = getCanonicalTabIndex(tabId);
  const list = opts?.itemOverride !== undefined ? [] : getListForTab(state, tabId);
  const sel = list.length > 0 ? Math.max(0, Math.min(state?.selected?.[slot] ?? 0, list.length - 1)) : 0;
  const item = opts?.itemOverride !== undefined ? opts.itemOverride : list[sel];
  const content = [];

  if (!item) {
    content.push(' ' + theme.muted('Select an item to inspect details.'));
    if (opts?.meta) opts.meta.maxScroll = 0;
    return renderBox({
      title: isPopup ? c.bold(theme.accent('Item Details')) : theme.subtle('Inspector'),
      width,
      height,
      content,
      focused: isPopup,
      dimInactive: !isPopup,
    });
  }

  const sep = ' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2)));
  const actionFooter = [];

  if (tabId === 'installed' && item.kind === 'distro') {
    content.push(` ${c.bold(theme.text(sanitizeText(item.distro.name)))} ${theme.muted(`· WSL${item.distro.version}`)}`);
    content.push(sep);
    content.push(
      kvRow(
        'State',
        item.distro.state === 'Running' ? theme.ok(`${icons.run} Running`) : theme.muted(`${icons.stop} Stopped`),
        innerW
      )
    );
    if (item.scan?.scanned) {
      const age = item.scan.scannedAt ? formatRelativeAge(item.scan.scannedAt) : '';
      const hCount = item.scan.harnesses?.length || 0;
      const lCount = (item.scan.lsps || []).filter((l) => l && (l.installed || l.opencodeConfigured)).length;
      content.push(
        kvRow(
          'Scan',
          theme.subtle(`${hCount} CLI(s), ${lCount} LSP(s)${item.scan.cached ? ` · cached ${age}` : ' · live'}`),
          innerW
        )
      );
    }
    content.push('');
    if (item.distro.state === 'Stopped') {
      for (const l of wrapText('Stopped distros are never auto-woken so WSL2 stays off and RAM stays free. Press [w] to scan live.', innerW - 2)) {
        content.push(' ' + theme.subtle(l));
      }
    } else {
      content.push(' ' + theme.subtle('Distro is running. Press [w] to rescan or [S] to stop & reclaim RAM.'));
    }
    if (!isPopup) {
      content.push('');
      const wslActs = [`${theme.keyCap('w')} ${theme.text('scan')}`];
      if (item.distro.state === 'Running') wslActs.push(`${theme.keyCap('S')} ${theme.warn('stop distro')}`);
      content.push(' ' + wslActs.join('  '));
    }
  } else if (tabId === 'installed' && item.kind === 'wsl-harness') {
    const hostMatch = (state?.harnesses || []).find((x) => x.id === item.harness.id);
    const wslSt = getWslHarnessStatus(item.harness, hostMatch);
    content.push(` ${c.bold(theme.text(sanitizeText(item.harness.name)))} ${theme.muted(`· WSL:${sanitizeText(item.distro.name)}`)}`);
    content.push(sep);
    content.push(kvRow('Status', statusBadge(wslSt), innerW));
    content.push(
      kvRow(
        'Version',
        `${theme.text(sanitizeText(item.harness.installedVersion || '—'))} ${theme.muted('→')} ${theme.accent2(formatLatestDisplay(hostMatch))}`,
        innerW
      )
    );
    content.push(kvRow('Path', theme.muted(sanitizeText(item.harness.activePath || '—')), innerW));
    content.push(kvRow('Update', theme.accent2(sanitizeText(item.harness.updateLabel || 'Manual')), innerW));
    if (!isPopup) {
      content.push('');
      content.push(` ${theme.keyCap('u')} ${theme.text('update in WSL')}  ${theme.keyCap('Enter')} ${theme.subtle('actions')}`);
    }
  } else if (tabId === 'installed' && item.kind === 'wsl-lsp') {
    const l = item.lsp || {};
    content.push(` ${c.bold(theme.info(sanitizeText(l.name || l.binary || 'LSP')))} ${theme.muted(`· WSL:${sanitizeText(item.distro.name)}`)}`);
    content.push(sep);
    content.push(kvRow('Kind', theme.info('WSL Language Server'), innerW));
    content.push(kvRow('Language', theme.text(sanitizeText(l.language || 'LSP')), innerW));
    if (l.binary) content.push(kvRow('Binary', theme.accent2(sanitizeText(l.binary)), innerW));
    const pathStatus = l.opencodeDisabled
      ? theme.muted('disabled in OpenCode')
      : l.workspaceRelative
        ? theme.info('workspace-relative')
        : l.installed === false
          ? theme.err(`${icons.error} missing binary`)
          : l.onPath
            ? theme.ok(`${icons.pathOk} on WSL PATH`)
            : theme.warn(`${icons.pathOff} off WSL PATH`);
    content.push(kvRow('Status', pathStatus, innerW));
    if (l.opencodeConfigured) {
      content.push(kvRow('OpenCode', l.opencodeDisabled ? theme.muted('disabled') : theme.ok('configured'), innerW));
    }
    content.push(kvRow('Path', theme.muted(sanitizeText(l.path || (l.workspaceRelative ? 'workspace-relative' : '—'))), innerW));
    if (!isPopup) {
      content.push('');
      content.push(` ${theme.keyCap('w')} ${theme.text('rescan distro')}  ${theme.keyCap('Enter')} ${theme.subtle('actions')}`);
    }
  } else if (tabId === 'installed' && item.itemKind === 'app') {
    const linked = item.harnessId ? (state?.harnesses || []).find((h) => h.id === item.harnessId) : null;
    content.push(` ${c.bold(theme.text(item.name))} ${theme.muted(`· ${item.vendor}`)}`);
    content.push(sep);
    content.push(kvRow('Kind', theme.ok(`${icons.desktop} Desktop App`), innerW));
    content.push(kvRow('Version', theme.text(sanitizeText(item.version || '—')), innerW));
    for (const comp of Array.isArray(item.companions) ? item.companions : []) {
      if (!comp?.installed) continue;
      const compArch = comp.arch ? ` (${comp.archLabel})` : '';
      content.push(kvRow('Server', theme.text(sanitizeText(`${comp.name} ${comp.version || 'installed'}${compArch}`)), innerW));
    }
    if (item.arch) {
      const archVal = item.archMismatch
        ? item.archStatus === 'incompatible'
          ? theme.err(`${icons.error} ${item.archLabel}`)
          : theme.warn(`${icons.warn} ${item.archLabel}`)
        : item.archStatus === 'unknown'
          ? theme.muted(`${item.archLabel} (unknown)`)
          : theme.ok(`${icons.ok} ${item.archLabel}`);
      content.push(kvRow('Arch', archVal, innerW));
      appendArchNoteLines(content, item, innerW);
    }
    if (item.runtime?.running) {
      content.push(kvRow('Runtime', theme.ok(`${icons.run} running (${formatBytes(item.runtime.ramBytes)})`), innerW));
    }
    content.push(kvRow('Category', theme.subtle(item.category || 'Desktop App'), innerW));
    content.push(kvRow('Source', theme.accent2(sanitizeText(item.source || '—')), innerW));
    if (linked) {
      const cliStatus = linked.installed
        ? theme.ok(`${icons.cli} ${linked.name} v${sanitizeText(linked.installedVersion || '?')}`)
        : theme.muted(`${icons.avail} ${linked.name} (CLI not installed)`);
      content.push(kvRow('CLI', cliStatus, innerW));
    }
    content.push(kvRow('Path', theme.muted(sanitizeText(item.installPath || '—')), innerW));
    if (item.description) {
      content.push('');
      const descLines = wrapText(item.description, innerW - 2);
      for (const l of descLines) {
        content.push(' ' + theme.subtle(l));
      }
    }
    if (!isPopup) {
      const acts = [];
      if (item.launchAction) acts.push(`${theme.keyCap('l')} ${theme.text('launch')}`);
      acts.push(`${theme.keyCap('a')} ${theme.subtle('toggle apps')}`);
      actionFooter.push(sep, ' ' + acts.join('  '));
    }
  } else if (tabId === 'installed' && (item.itemKind === 'utility' || item.itemKind === 'mcp' || item.itemKind === 'skill' || item.itemKind === 'lsp')) {
    const kindLabels = {
      utility: theme.warn('Utility (UTIL)'),
      mcp: theme.accent2('MCP Server (MCP)'),
      skill: theme.ok('Agent Skill (SKL)'),
      lsp: theme.info('Language Server (LSP)'),
    };
    const isSkill = item.itemKind === 'skill';
    const skDupStatus = isSkill ? resolveSkillDuplicateStatus(item) : null;
    const skVerInfo = isSkill ? resolveSkillCopyVersionInfo(item) : null;
    const isMultiCopySkill = isSkill && (skVerInfo?.copies?.length || 0) >= 2;

    content.push(` ${c.bold(theme.text(sanitizeText(item.name)))} ${theme.muted(`· ${sanitizeText(item.vendor || item.category || item.itemKind)}`)}`);
    content.push(sep);
    content.push(kvRow('Kind', kindLabels[item.itemKind], innerW));
    if (isSkill && skDupStatus === 'override') {
      content.push(kvRow('Status', theme.accent2(`${icons.auto} override (modified)`), innerW));
    } else if (isSkill && skDupStatus === 'identical') {
      content.push(kvRow('Status', theme.warn(`${icons.dup} duplicate (identical)`), innerW));
    } else if (isSkill && skDupStatus === 'unverified') {
      content.push(kvRow('Status', theme.warn(`${icons.warn} unverified (large file)`), innerW));
    } else {
      content.push(kvRow('Status', statusBadge(resolveStatusBadgeKey(item)), innerW));
    }
    if (isSkill && skVerInfo?.versionMismatch) {
      const warnGlyph = getIconMode() === 'ascii' ? '!' : '⚠';
      const mismatchLabel = skVerInfo.versionsSummary
        ? `${warnGlyph} mismatch (${skVerInfo.versionsSummary})`
        : `${warnGlyph} mismatch`;
      content.push(kvRow('Versions', theme.warn(c.bold(mismatchLabel)), innerW));
    } else if (item.installedVersion || item.latestVersion) {
      content.push(
        kvRow(
          'Version',
          `${theme.text(sanitizeText(item.installedVersion || '—'))}${item.latestVersion ? ` ${theme.muted('→')} ${theme.accent2(sanitizeText(item.latestVersion))}` : ''}`,
          innerW
        )
      );
    }
    if (item.worksWithLabel) {
      content.push(kvRow('Works with', theme.accent2(sanitizeText(item.worksWithLabel)), innerW));
    }
    content.push(kvRow('Source', theme.subtle(sanitizeText(item.source || '—')), innerW));
    if (isMultiCopySkill) {
      const copies = skVerInfo.copies;
      content.push(kvRow('Copies', theme.subtle(`${copies.length} locations`), innerW));
      const bullet = getIconMode() === 'ascii' ? '-' : '•';
      const maxCopies = unclipped ? copies.length : Math.min(copies.length, 4);
      for (let i = 0; i < maxCopies; i++) {
        const cp = copies[i];
        const scopeLabel = cp.scope ? sanitizeText(cp.scope) : i === 0 ? 'Primary' : `Copy ${i + 1}`;
        const verTag = cp.version ? ` ${formatSkillVersionTag(cp.version)}` : '';
        const copyPrefixPlain = ` ${bullet} ${scopeLabel}${verTag} `;
        const availPathW = Math.max(8, innerW - visibleLength(copyPrefixPlain) - 1);
        const pathPart = unclipped ? sanitizeText(cp.path || '') : compactDisplayPath(cp.path, availPathW);
        const scopeStyled =
          i === 0 ? theme.text(scopeLabel) : skDupStatus === 'identical' ? theme.warn(scopeLabel) : theme.accent2(scopeLabel);
        const verStyled = verTag
          ? skVerInfo.versionMismatch
            ? theme.warn(c.bold(verTag))
            : theme.accent2(verTag)
          : '';
        const line = ` ${theme.muted(bullet)} ${scopeStyled}${verStyled}${pathPart ? ` ${theme.muted(pathPart)}` : ''}`;
        content.push(truncateVisible(line, innerW));
      }
      if (!unclipped && copies.length > 4) {
        content.push(truncateVisible(`   ${theme.muted(`+${copies.length - 4} more copy(ies)`)}`, innerW));
      }
    } else if (item.activePath) {
      content.push(kvRow('Path', theme.muted(sanitizeText(item.activePath)), innerW));
    }
    if (item.itemKind === 'utility') {
      if (item.updateAction?.cmd && item.updateAction.label) {
        content.push(kvRow('Update', theme.accent2(sanitizeText(item.updateAction.label)), innerW));
      } else if (!item.updateAction?.cmd) {
        const bundledLabel = item.bundledByHarnessName || item.bundledByHarnessId || '';
        const rawReason =
          typeof item.updateWithheldReason === 'string' && item.updateWithheldReason.trim()
            ? item.updateWithheldReason.trim()
            : bundledLabel
              ? `Bundled with ${bundledLabel} — update ${bundledLabel} or install a standalone copy.`
              : item.updateAction === null || item.updateStatus === 'outdated'
                ? `Automatic update unavailable (${item.source || 'managed externally'}) — press [Enter] for options.`
                : '';
        if (rawReason) {
          const isAsciiMode = getIconMode() === 'ascii';
          const safeReason = sanitizeText(rawReason).replace(/—/g, isAsciiMode ? '--' : '—');
          const updateSummary = bundledLabel
            ? theme.warn(`via ${sanitizeText(bundledLabel)}`)
            : theme.muted('Manual / withheld');
          content.push(kvRow('Update', updateSummary, innerW));
          const highlightNote = Boolean(bundledLabel || item.updateStatus === 'outdated');
          const noteStyle = highlightNote ? theme.warn : theme.subtle;
          const prefix = highlightNote ? `${icons.warn} ` : '';
          const wrapped = wrapText(prefix + safeReason, Math.max(8, innerW - 3));
          for (const l of wrapped) {
            content.push('  ' + noteStyle(l));
          }
        }
      }
    }
    if (item.homepage) content.push(kvRow('Home', theme.muted(sanitizeText(item.homepage)), innerW));
    if (item.description) {
      content.push('');
      const descLines = wrapText(item.description, innerW - 2);
      for (const l of descLines) {
        content.push(' ' + theme.subtle(l));
      }
    }
    if (!isPopup) {
      const acts = [];
      if (item.itemKind === 'utility' && item.updateAction?.cmd) acts.push(`${theme.keyCap('u')} ${theme.text('update')}`);
      if (!item.inPath && item.addToPathAction) acts.push(`${theme.keyCap('p')} ${theme.warn('add PATH')}`);
      if (isSkill) {
        if (skDupStatus === 'override' || isMultiCopySkill) {
          acts.push(`${theme.keyCap('v')} ${theme.accent2(skDupStatus === 'override' ? 'diff' : 'preview')}`);
        } else if (item.activePath) {
          acts.push(`${theme.keyCap('v')} ${theme.text('preview')}`);
        }
        if (hasSkillDoctorDiagnostic(state, item)) {
          acts.push(`${theme.keyCap('d')} ${theme.warn('doctor')}`);
        }
      }
      if (item.homepage) acts.push(`${theme.keyCap('o')} ${theme.subtle('web')}`);
      acts.push(`${theme.keyCap('Enter')} ${theme.text('actions')}`);
      actionFooter.push(sep, truncateVisible(' ' + acts.join('  '), innerW));
    }
  } else if (tabId === 'installed') {
    content.push(` ${c.bold(theme.text(item.name))} ${theme.muted(`· ${item.vendor}`)}`);
    content.push(sep);
    content.push(kvRow('Kind', item.itemKind === 'tui' ? theme.accent(`${icons.cli} Agent TUI`) : theme.accent2(`${icons.cli} CLI Harness`), innerW));
    content.push(kvRow('Status', statusBadge(item.updateStatus), innerW));
    content.push(kvRow('PATH', item.inPath ? theme.ok(`${icons.pathOk} on PATH`) : theme.warn(`${icons.pathOff} missing from PATH`), innerW));
    if (item.arch) {
      const archVal = item.archMismatch
        ? item.archStatus === 'incompatible'
          ? theme.err(`${icons.error} ${item.archLabel}`)
          : theme.warn(`${icons.warn} ${item.archLabel}`)
        : item.archStatus === 'unknown'
          ? theme.muted(`${item.archLabel} (unknown)`)
          : theme.ok(`${icons.ok} ${item.archLabel} (native)`);
      content.push(kvRow('Arch', archVal, innerW));
      appendArchNoteLines(content, item, innerW);
    }
    content.push(kvRow('Version', `${theme.text(sanitizeText(item.installedVersion || '—'))} ${theme.muted('→')} ${theme.accent2(formatLatestDisplay(item))}`, innerW));
    content.push(kvRow('Source', theme.subtle(sanitizeText(item.source || '—')), innerW));
    if (state?.detectDesktopApps && item.desktopApp) {
      const extra = item.desktopApps?.length > 1 ? ` +${item.desktopApps.length - 1}` : '';
      content.push(
        kvRow('Desktop', theme.ok(`${icons.desktop} ${item.desktopApp.name} v${sanitizeText(item.desktopApp.version || '?')}${extra}`), innerW)
      );
    }
    if (item.runtime?.running) {
      content.push(kvRow('Runtime', theme.ok(`${icons.run} running (${formatBytes(item.runtime.ramBytes)})`), innerW));
    }
    if (item.sizeBytes) content.push(kvRow('Install', theme.subtle(formatBytes(item.sizeBytes)), innerW));
    const isFootprintCapped = Boolean(item.diskFootprintCapped);
    const isFootprintUnscanned = Boolean(item.diskFootprintUnscanned || (isFootprintCapped && item.dataBytes === null));
    const hasDataFootprint =
      (typeof item.dataBytes === 'number' && item.dataBytes > 0) ||
      isFootprintUnscanned ||
      (isFootprintCapped &&
        ((Array.isArray(item.dataDirs) && item.dataDirs.length > 0) ||
          (Array.isArray(item.cacheDirs) && item.cacheDirs.length > 0)));
    if (hasDataFootprint) {
      const ascii = getIconMode() === 'ascii';
      const dataLabel = isFootprintUnscanned
        ? 'unscanned (cap reached)'
        : formatDiskFootprint(item.dataBytes || 0, { capped: isFootprintCapped, ascii });
      let cachePart = '';
      const hasCacheDirs = Array.isArray(item.cacheDirs) && item.cacheDirs.length > 0;
      if (typeof item.cacheBytes === 'number' && item.cacheBytes > 0) {
        cachePart = ` · ${formatDiskFootprint(item.cacheBytes, { capped: isFootprintCapped, ascii })} cache`;
      } else if (hasCacheDirs && (isFootprintCapped || isFootprintUnscanned)) {
        cachePart = isFootprintUnscanned
          ? ` · ${item.cacheDirs.length} cache dir(s) (unscanned)`
          : ` · ${formatDiskFootprint(0, { capped: true, ascii })} cache`;
      }
      const dataValue = `${dataLabel}${cachePart}`;
      content.push(
        kvRow('Data', isFootprintCapped || isFootprintUnscanned ? theme.warn(dataValue) : theme.subtle(dataValue), innerW)
      );
    }
    if (item.pinnedVersion) {
      content.push(kvRow('Pinned', theme.accent2(`v${item.pinnedVersion} (skipped in update all)`), innerW));
    }
    content.push(kvRow('Path', theme.muted(sanitizeText(item.activePath || '—')), innerW));
    content.push(kvRow('Update', theme.accent2(sanitizeText(item.updateAction?.label || 'Manual')), innerW));

    if (item.healthNote) {
      content.push('');
      for (const l of wrapText(item.healthNote, innerW - 2)) content.push(' ' + theme.err(l));
    }
    if (item.healthDetail) {
      const detailLines = wrapText(`Log: ${item.healthDetail}`, innerW - 2);
      for (const l of detailLines) {
        content.push(' ' + theme.warn(l));
      }
    }
    if (item.duplicates?.length) {
      content.push('');
      content.push(` ${theme.warn(`▲ ${item.duplicates.length} duplicate install(s):`)}`);
      for (const d of unclipped ? item.duplicates : item.duplicates.slice(0, 2)) {
        content.push(' ' + truncateVisible(theme.muted(`  • ${d.source} (${d.sizeBytes ? formatBytes(d.sizeBytes) : d.reason})`), innerW - 1));
      }
    }
    if (!isPopup) {
      const acts = [];
      if (item.health === 'needs-repair') acts.push(`${theme.keyCap('u')} ${theme.text('repair')}`);
      else if (item.updateAction?.cmd) acts.push(`${theme.keyCap('u')} ${theme.text('update')}`);
      if (item.duplicates?.length) acts.push(`${theme.keyCap('x')} ${theme.warn('fix dupes')}`);
      if (!item.inPath && item.addToPathAction) acts.push(`${theme.keyCap('p')} ${theme.warn('add PATH')}`);
      if (item.doctorAction) acts.push(`${theme.keyCap('d')} ${theme.text('doctor')}`);
      if (acts.length) {
        actionFooter.push(sep, ' ' + acts.join('  '));
      }
    }
  } else if (tabId === 'discover') {
    const kindLabels = {
      cli: 'CLI Harness',
      tui: 'Agent TUI',
      app: 'Desktop App',
      utility: 'Coding Utility',
      mcp: 'MCP Server',
      skill: 'Agent Skill Pack',
      lsp: 'Language Server (LSP)',
    };
    content.push(` ${c.bold(theme.text(item.name))} ${theme.muted(`· ${item.vendor}`)}`);
    content.push(sep);
    if (item.archived === true) {
      for (const l of wrapText(`${icons.warn} Archived upstream — check homepage for active fork`, innerW - 2)) {
        content.push(' ' + theme.warn(l));
      }
    }
    const kindText = kindLabels[item.discoverKind] || item.category || 'Tool';
    const kindVal =
      item.discoverKind === 'utility' && item.hmCore === true
        ? `${theme.accent2(kindText)} ${theme.info('[HM Core]')}`
        : theme.accent2(kindText);
    content.push(kvRow('Kind', kindVal, innerW));
    content.push(
      kvRow(
        'Status',
        item.alreadyInstalled
          ? theme.ok(`${icons.check} Installed`)
          : item.partialMatch
            ? theme.warn('◐ Partial pack installed')
            : theme.subtle(`${icons.avail} Available`),
        innerW
      )
    );
    const worksWith =
      item?.worksWithInfo && Array.isArray(item.worksWithInfo.matchedInstalled)
        ? item.worksWithInfo
        : formatWorksWith(item, collectInstalledCompatIds(state));
    if (worksWith.label) {
      const matchedList = Array.isArray(worksWith.matchedInstalled) ? worksWith.matchedInstalled : [];
      const safeWwLabel = sanitizeText(worksWith.label);
      const labelStyle = worksWith.isExclusive
        ? matchedList.length > 0
          ? theme.ok
          : theme.warn
        : worksWith.isUniversal
          ? theme.info
          : theme.accent2;
      const matchBadge = worksWith.isExclusive
        ? matchedList.length > 0
          ? theme.muted(`(${icons.check} installed)`)
          : ''
        : !worksWith.isUniversal && matchedList.length > 0
          ? theme.ok(`(${matchedList.length} installed)`)
          : '';
      const valBudget = Math.max(4, innerW - 13);
      const combined = matchBadge ? `${labelStyle(safeWwLabel)} ${matchBadge}` : labelStyle(safeWwLabel);
      if (visibleLength(combined) <= valBudget) {
        content.push(kvRow('Works with', combined, innerW));
      } else {
        const wrappedWw = wrapText(safeWwLabel, valBudget);
        const contIndent = ' '.repeat(12);
        for (let i = 0; i < wrappedWw.length; i++) {
          const isLast = i === wrappedWw.length - 1;
          const styledLine = labelStyle(wrappedWw[i]);
          if (isLast && matchBadge && visibleLength(styledLine) + 1 + visibleLength(matchBadge) <= valBudget) {
            content.push(i === 0 ? kvRow('Works with', `${styledLine} ${matchBadge}`, innerW) : `${contIndent}${styledLine} ${matchBadge}`);
          } else {
            content.push(i === 0 ? kvRow('Works with', styledLine, innerW) : `${contIndent}${truncateVisible(styledLine, valBudget)}`);
            if (isLast && matchBadge) {
              content.push(`${contIndent}${truncateVisible(matchBadge, valBudget)}`);
            }
          }
        }
      }
    }
    if (item.stars) content.push(kvRow('Stars', theme.accent(`${icons.star} ${formatStars(item.stars)}`), innerW));
    const velLabel = sanitizeText(item.velocityLabel || '').trim();
    if (velLabel) {
      content.push(kvRow('Trending', theme.ok(velLabel), innerW));
    }
    if (item.latestVersion) content.push(kvRow('Latest', theme.accent2(sanitizeText(item.latestVersion)), innerW));
    if (item.lastPushedAt) {
      const pushDate = sanitizeText(String(item.lastPushedAt)).slice(0, 10);
      if (pushDate) {
        content.push(kvRow('Last Push', item.isStale ? theme.warn(pushDate) : theme.muted(pushDate), innerW));
      }
    }
    if (item.addedAt) {
      content.push(kvRow('Added', item.isNew ? theme.accent(`${item.addedAt} · NEW`) : theme.muted(item.addedAt), innerW));
    }
    content.push(
      kvRow(
        'Category',
        theme.subtle(
          item.discoverKind === 'skill'
            ? item.skillCategoryLabel || item.category || '—'
            : item.category || item.subCategoryLabel || '—'
        ),
        innerW
      )
    );
    content.push(kvRow('Via', theme.info(item.via || 'web'), innerW));
    if (item.homepage) content.push(kvRow('Home', theme.muted(item.homepage), innerW));
    content.push('');
    const discoverDescLines = wrapText(item.description || '', innerW - 2);
    for (const l of discoverDescLines) {
      content.push(' ' + theme.subtle(l));
    }
    content.push('');
    content.push(' ' + theme.muted('Install command:'));
    const discoverCmdLines = wrapText(item.defaultInstall?.label || 'Manual', innerW - 3);
    for (const l of discoverCmdLines) {
      content.push('  ' + theme.accent2(l));
    }
    const wslCmd = IS_WIN && state?.wslInfo?.distros?.length > 0 ? getDiscoverWslInstallCmd(item) : null;
    if (wslCmd) {
      content.push(kvRow('WSL', theme.info(sanitizeText(wslCmd)), innerW));
    }
    if (item.shimOnly) {
      content.push(' ' + theme.warn('○ VS Code shim detected — press [i] to install CLI.'));
    }
    if (!isPopup) {
      const dActs = [];
      if (item.defaultInstall?.cmd) dActs.push(`${theme.keyCap('i')} ${theme.ok(item.alreadyInstalled ? 'reinstall' : 'install')}`);
      if (item.homepage) dActs.push(`${theme.keyCap('o')} ${theme.subtle('web')}`);
      dActs.push(`${theme.keyCap('Enter')} ${theme.text(wslCmd ? 'actions / WSL' : 'more')}`);
      actionFooter.push(sep, ' ' + dActs.join(' '));
    }
  }

  // Scrollable Inspector viewport
  // Keep five metadata rows in a short stacked pane when there is no description or remediation.
  const hasDetail = item.description || item.healthDetail || item.healthNote || item.updateWithheldReason;
  if (!hasDetail && actionFooter.length && height - 2 - actionFooter.length < 5) {
    content.push(...actionFooter);
    actionFooter.length = 0;
  }
  const bodyLines = isCompact ? content.filter((line) => line !== '') : content;
  const innerH = Math.max(1, height - 2 - (isPopup ? 2 : actionFooter.length));
  const maxScroll = Math.max(0, bodyLines.length - innerH);
  const scrollOff = Math.max(0, Math.min(Math.floor(Number(state?.inspectorScroll) || 0), maxScroll));
  const sliced = bodyLines.slice(scrollOff, scrollOff + innerH);
  if (opts?.meta) opts.meta.maxScroll = maxScroll;
  const rightTitle = maxScroll > 0
    ? theme.muted(`${scrollOff + 1}-${Math.min(bodyLines.length, scrollOff + innerH)}/${bodyLines.length}${isPopup ? '' : ' [ ]'}`)
    : '';

  if (isPopup) {
    while (sliced.length < innerH) sliced.push('');
    sliced.push(sep);
    sliced.push(
      truncateVisible(
        ` ${theme.keyCap('↑↓')} ${theme.subtle('scroll')}  ${theme.keyCap('Enter')} ${c.bold(theme.ok('actions'))}  ${theme.keyCap('c')} ${theme.subtle('copy')}  ${theme.keyCap('Esc')}/${theme.keyCap('Space')} ${theme.subtle('close')}`,
        innerW
      )
    );
  } else {
    sliced.push(...actionFooter);
  }

  return renderBox({
    title: isPopup ? c.bold(theme.accent('Item Details')) : theme.subtle('Inspector'),
    rightTitle,
    width,
    height,
    content: sliced,
    focused: isPopup,
    dimInactive: !isPopup,
    scrollbar: { offset: scrollOff, visible: innerH, total: bodyLines.length },
  });
}

export function renderFooterNotice(n, width) {
  const badge =
    n.level === 'error'
      ? theme.err(c.bold(`${icons.error} ERROR:`))
      : n.level === 'warn'
        ? theme.warn(c.bold(`${icons.warn} NOTE:`))
        : n.level === 'ok'
          ? theme.ok(`${icons.check}`)
          : theme.info('·');
  const msgCol = n.level === 'error' ? theme.err : n.level === 'warn' ? theme.warn : theme.text;
  const dismiss = `  ${theme.keyCap('Esc')} ${theme.muted('dismiss')}`;
  const maxMsgW = Math.max(12, width - visibleLength(badge) - visibleLength(dismiss) - 3);
  return ' ' + badge + ' ' + truncateVisible(msgCol(sanitizeText(n.text)), maxMsgW) + dismiss;
}

export function buildFooter(state, width) {
  const isAscii = getIconMode() === 'ascii';
  const scrollHint = isAscii ? '^v' : '↑↓';
  const lrHint = isAscii ? '<>' : '←→';
  const topModal = getTopActiveModal(state);

  if (!topModal && state?.filtering) {
    return truncateVisible(
      ` ${theme.accent2('Filter:')} ${c.bold(theme.text('/' + sanitizeText(state.filter || '') + (isAscii ? '_' : '▌')))}   ${theme.keyCap('Enter')} ${theme.ok('apply')}  ${theme.keyCap('Esc')} ${theme.subtle('clear')}`,
      width
    );
  }

  switch (topModal) {
    case 'help':
      return truncateVisible(
        ` ${theme.keyCap(scrollHint)} ${theme.subtle('scroll')}  ${theme.keyCap('Esc')} ${theme.subtle('close help')}`,
        width
      );
    case 'theme':
      return truncateVisible(
        ` ${theme.keyCap(scrollHint)} ${theme.subtle('preview theme')}  ${theme.keyCap('Enter')} ${theme.ok('save')}  ${theme.keyCap('Esc')} ${theme.subtle('revert')}`,
        width
      );
    case 'settings':
      return truncateVisible(
        ` ${theme.keyCap(scrollHint)} ${theme.subtle('select')}  ${theme.keyCap('Enter')} ${theme.ok('toggle/edit')}  ${theme.keyCap('/')} ${theme.subtle('search')}  ${theme.keyCap('Esc')} ${theme.subtle('close')}`,
        width
      );
    case 'welcome':
      if (state.welcomeModal.mode === 'whats-new') {
        return truncateVisible(
          ` ${theme.keyCap(scrollHint)} ${theme.subtle('scroll')}  ${theme.keyCap('Enter')}/${theme.keyCap('Esc')}/${theme.keyCap('q')} ${theme.ok('continue')}  ${theme.keyCap('P')} ${theme.subtle('prefs')}`,
          width
        );
      }
      return truncateVisible(
        ` ${theme.keyCap(scrollHint)} ${theme.subtle('select')}  ${theme.keyCap(lrHint)} ${theme.subtle('change')}  ${theme.keyCap('Enter')} ${theme.ok('continue')}  ${theme.keyCap(',')} ${theme.subtle('prefs')}  ${theme.keyCap('Esc')}/${theme.keyCap('q')} ${theme.subtle('skip')}`,
        width
      );
    case 'palette':
      return truncateVisible(
        ` ${theme.keyCap(scrollHint)} ${theme.subtle('move')}  ${theme.keyCap('Enter')} ${theme.ok('run')}  ${theme.keyCap('Ctrl+U')} ${theme.subtle('clear')}  ${theme.keyCap('Esc')} ${theme.subtle('close')}`,
        width
      );
    case 'processes':
      return truncateVisible(
        ` ${theme.keyCap(scrollHint)} ${theme.subtle('scroll')}  ${theme.keyCap('r')} ${theme.text('refresh')}  ${theme.keyCap('s')} ${theme.subtle('sort Installed by RAM')}  ${theme.keyCap('Esc')} ${theme.subtle('close')}`,
        width
      );
    case 'notices':
      return truncateVisible(
        ` ${theme.keyCap(scrollHint)} ${theme.subtle('scroll')}  ${theme.keyCap('c')} ${theme.subtle('copy')}  ${theme.keyCap('B')} ${theme.accent2('bug report')}  ${theme.keyCap('X')} ${theme.subtle('clear log')}  ${theme.keyCap('Esc')}/${theme.keyCap('N')} ${theme.subtle('close')}`,
        width
      );
    case 'actionMenu':
      return truncateVisible(
        ` ${theme.keyCap(scrollHint)} ${theme.subtle('select action')}  ${theme.keyCap('Enter')} ${theme.ok('run')}  ${theme.keyCap('Esc')} ${theme.subtle('cancel')}`,
        width
      );
    case 'diff': {
      const pairHint =
        Array.isArray(state.diffModal.pairs) && state.diffModal.pairs.length > 1
          ? `${theme.keyCap('[/]')} ${theme.subtle('pair')}  `
          : '';
      const doctorHint = canDiffModalOpenDoctor(state, state.diffModal)
        ? `${theme.keyCap('d')} ${theme.warn('doctor')}  `
        : '';
      return truncateVisible(
        ` ${theme.keyCap(scrollHint)} ${theme.subtle('scroll')}  ${theme.keyCap('n/N')} ${theme.subtle('hunk')}  ${theme.keyCap('f')} ${theme.subtle('full/diff')}  ${theme.keyCap('s')} ${theme.subtle('side/uni')}  ${pairHint}${doctorHint}${theme.keyCap('c')} ${theme.subtle('copy')}  ${theme.keyCap('B')} ${theme.subtle('bug')}  ${theme.keyCap('Esc')} ${theme.text('close')}`,
        width
      );
    }
    case 'bugReport': {
      const bm = state.bugReportModal;
      if (bm.editingDescription) {
        const bar = ` ${theme.keyCap('Enter')} ${theme.ok('save description')}  ${theme.keyCap('Ctrl+U')} ${theme.subtle('clear')}  ${theme.keyCap('Esc')} ${theme.text('cancel edit')}`;
        return truncateVisible(isAscii ? bar.replaceAll('…', '...') : bar, width);
      }
      if (bm.submitting) {
        const busyText =
          bm.submittingAction === 'browser' ? 'Opening browser...' : 'Submitting via gh CLI...';
        const bar = ` ${theme.warn(busyText)}  ${theme.keyCap('Esc')} ${theme.subtle('cancel')}`;
        return truncateVisible(isAscii ? bar.replaceAll('…', '...') : bar, width);
      }
      const enabled = bm.bugReportEnabled !== false;
      const isBrowserOnly = bm.ghStatus === 'browser-only';
      const ghPart =
        enabled && !isBrowserOnly && bm.ghStatus === 'ready'
          ? `${theme.keyCap('G')} ${theme.accent2('gh issue')}  `
          : enabled && !isBrowserOnly && bm.ghStatus === 'timeout'
            ? `${theme.keyCap('G')} ${theme.warn('retry gh')}  `
            : enabled && !isBrowserOnly && bm.ghStatus === 'unavailable' && bm.ghInstallAction?.cmd
              ? `${theme.keyCap('I')} ${theme.accent2('install gh')}  `
              : '';
      const openPart = enabled ? `${theme.keyCap('O')}/${theme.keyCap('Enter')} ${theme.ok('browser')}  ` : '';
      const diagPart = `${theme.keyCap('D')} ${bm.includeDiagnostics ? theme.ok('diag:on') : theme.subtle('diag')}  `;
      const bar = ` ${openPart}${ghPart}${theme.keyCap('E')} ${theme.accent2('edit')}  ${diagPart}${theme.keyCap('C')} ${theme.subtle('copy')}  ${theme.keyCap(scrollHint)} ${theme.subtle('scroll')}  ${theme.keyCap('Esc')} ${theme.text('close')}`;
      const truncated = truncateVisible(isAscii ? bar.replaceAll('…', '...') : bar, width);
      return isAscii ? truncated.replaceAll('…', '...') : truncated;
    }
    case 'text': {
      const doctorHint = canTextModalOpenDoctor(state, state.textModal)
        ? `${theme.keyCap('d')} ${theme.warn('doctor')}  `
        : '';
      return truncateVisible(
        ` ${theme.keyCap(scrollHint)} ${theme.subtle('scroll')}  ${doctorHint}${theme.keyCap('c')} ${theme.subtle('copy')}  ${theme.keyCap('a')} ${theme.accent2('ask agent')}  ${theme.keyCap('B')} ${theme.subtle('bug')}  ${state.textModal.url ? `${theme.keyCap('o')} ${theme.accent2('open url')}  ` : ''}${theme.keyCap('Esc')} ${theme.text('close')}`,
        width
      );
    }
    case 'picker':
      return truncateVisible(
        ` ${theme.keyCap(scrollHint)} ${theme.subtle('pick kept copy')}  ${theme.keyCap('Enter')} ${theme.ok('continue')}  ${theme.keyCap('Esc')} ${theme.subtle('cancel')}`,
        width
      );
    case 'confirm':
      return truncateVisible(
        ` ${theme.keyCap(lrHint)} ${theme.subtle('choose')}  ${theme.keyCap('Enter')} ${theme.ok('select')}  ${theme.keyCap('y')} ${theme.ok('confirm')}  ${theme.keyCap('n')} ${theme.subtle('cancel')}`,
        width
      );
    case 'backup': {
      const bm = state.backupModal;
      if (bm.view === 'diff') {
        return truncateVisible(
          ` ${theme.keyCap(scrollHint)} ${theme.subtle('scroll')}  ${theme.keyCap('r')} ${theme.warn('restore file')}  ${theme.keyCap('Backspace')} ${theme.subtle('files')}  ${theme.keyCap('Esc')} ${theme.text('close')}`,
          width
        );
      }
      if (bm.view === 'files') {
        return truncateVisible(
          ` ${theme.keyCap(scrollHint)} ${theme.subtle('select')}  ${theme.keyCap('Enter')}/${theme.keyCap('v')} ${theme.ok('diff')}  ${theme.keyCap('r')} ${theme.warn('restore')}  ${theme.keyCap('R')} ${theme.warn('restore all')}  ${theme.keyCap('Backspace')} ${theme.subtle('back')}`,
          width
        );
      }
      return truncateVisible(
        ` ${theme.keyCap(scrollHint)} ${theme.subtle('select')}  ${theme.keyCap('Enter')} ${theme.ok('inspect')}  ${theme.keyCap('n')} ${theme.accent2('new backup')}  ${theme.keyCap('Esc')} ${theme.text('close')}`,
        width
      );
    }
    case 'modal':
      if (!state.modal.running && state.modal.done && state.modal.ok && state.modal.allowRestart) {
        return truncateVisible(
          ` ${theme.keyCap('R')} ${c.bold(theme.ok('Restart hm now'))}  ${theme.keyCap('c')} ${theme.subtle('copy')}  ${theme.keyCap('a')} ${theme.accent2('ask agent')}  ${theme.keyCap('Enter')}/${theme.keyCap('Esc')} ${theme.subtle('stay & refresh')}`,
          width
        );
      }
      if (
        !state.modal.running &&
        state.modal.done &&
        !state.modal.cancelled &&
        Array.isArray(state.modal.blockedInstallScripts) &&
        state.modal.blockedInstallScripts.length > 0 &&
        (state.modal.allowScriptsRemediation?.canRunInPrefix ||
          (Array.isArray(state.modal.allowScriptsGroups) && state.modal.allowScriptsGroups.length > 0))
      ) {
        return truncateVisible(
          ` ${theme.keyCap('A')} ${c.bold(theme.warn('Approve scripts policy'))}  ${theme.keyCap('Enter')} ${theme.text('done & refresh')}  ${theme.keyCap('c')} ${theme.subtle('copy')}  ${theme.keyCap(scrollHint)} ${theme.subtle('scroll')}`,
          width
        );
      }
      return truncateVisible(
        state.modal.running
          ? ` ${theme.keyCap('c')} ${theme.subtle('copy')}  ${theme.keyCap('x')} ${theme.err('cancel command')}  ${theme.keyCap(scrollHint)} ${theme.subtle('scroll')}  ${theme.keyCap('G')} ${theme.subtle('follow')}`
          : ` ${theme.keyCap('Enter')} ${theme.text('done & refresh')}  ${theme.keyCap('c')} ${theme.subtle('copy')}  ${theme.keyCap('a')} ${theme.accent2('ask agent')}  ${theme.keyCap(scrollHint)} ${theme.subtle('scroll')}`,
        width
      );
    case 'detailPopup': {
      if (state?.notice) {
        return renderFooterNotice(state.notice, width);
      }
      const bar = ` ${theme.keyCap(scrollHint)} ${theme.subtle('scroll')}  ${theme.keyCap('Enter')} ${theme.ok('actions')}  ${theme.keyCap('c')} ${theme.subtle('copy')}  ${theme.keyCap('B')} ${theme.subtle('bug')}  ${theme.keyCap('Esc')}/${theme.keyCap('Space')} ${theme.subtle('close')}`;
      return truncateVisible(isAscii ? bar.replaceAll('…', '...') : bar, width);
    }
    default:
      break;
  }

  // Prioritize persistent error / warning / success notices so they are NEVER truncated behind key hints
  if (state?.notice) {
    return renderFooterNotice(state.notice, width);
  }

  const effectiveUi = getEffectiveUi(state);
  const safeTab = clampTabIndex(state?.tab, state);
  const tabId = getTabId(safeTab, state);
  const slot = getCanonicalTabIndex(tabId);
  const viewToggleLabel = effectiveUi.viewMode === 'full' ? 'simple' : 'full';
  let pairs;
  if (tabId === 'installed' && state?.tabFilter?.installed === 'wsl') {
    const cur = getListForTab(state, tabId)[state?.selected?.[slot] ?? 0];
    pairs = [['←→', 'tabs'], ['g', 'filter'], ['w', 'scan'], ['S', 'stop WSL']];
    if (cur?.kind === 'wsl-harness') pairs.push(['u', 'update']);
    pairs.push(['r', 'refresh'], ['Space', 'details'], ['Enter', 'actions'], ['V', viewToggleLabel], [':', 'cmds'], ['q', 'quit']);
  } else if (tabId === 'installed') {
    const batchCount = getSelectedBatchItems(state, 'installed').length;
    if (batchCount > 0) {
      pairs = [
        ['u', `update selected (${batchCount})`],
        ['b', 'toggle'],
        ['Esc', 'clear'],
        ['r', 'refresh'],
        ['←→', 'tabs'],
        [':', 'cmds'],
        ['q', 'quit'],
      ];
    } else {
      const installedList = getListForTab(state, tabId);
      const cur = installedList[state?.selected?.[slot] ?? 0];
      const outdatedCount = getScopedUpdateTargets(state, installedList).length;
      // #372: the header badge counts every outdated item; show auto/total when some need a manual update.
      const totalOutdated = installedList.filter((h) => h?.updateStatus === 'outdated' && !h.ignored).length;
      const updateAllLabel =
        outdatedCount < totalOutdated
          ? `update all (${outdatedCount}/${totalOutdated})`
          : `update all (${outdatedCount})`;
      pairs = [['←→', 'tabs'], ['Space', 'details'], ['Enter', 'actions']];
      if (cur?.itemKind === 'app') {
        pairs.push(['l', 'launch']);
        if (outdatedCount > 0) pairs.push(['U', updateAllLabel]);
        pairs.push(['a', 'apps']);
      } else if (cur?.itemKind === 'skill') {
        const skDup = resolveSkillDuplicateStatus(cur);
        const hasMulti =
          (Array.isArray(cur.copyHashes) && cur.copyHashes.length >= 2) ||
          (Array.isArray(cur.paths) && cur.paths.length >= 2);
        if (skDup === 'override' || hasMulti) {
          pairs.push(['v', skDup === 'override' ? 'diff' : 'preview']);
        } else if (cur.activePath) {
          pairs.push(['v', 'preview']);
        }
        if (outdatedCount > 0) pairs.push(['U', updateAllLabel]);
        if (hasSkillDoctorDiagnostic(state, cur)) {
          pairs.push(['d', 'doctor']);
        }
      } else {
        pairs.push(['u', cur?.health === 'needs-repair' ? 'repair' : 'update']);
        if (outdatedCount > 0) pairs.push(['U', updateAllLabel]);
        if (cur?.duplicates?.length) pairs.push(['x', 'dupes']);
        if (cur && !cur.inPath && cur.addToPathAction) pairs.push(['p', 'PATH']);
      }
      pairs.push(['r', 'refresh'], ['V', viewToggleLabel], [':', 'cmds'], ['P', 'prefs'], ['q', 'quit']);
    }
  } else if (tabId === 'discover') {
    const batchCount = getSelectedBatchItems(state, 'discover').length;
    if (batchCount > 0) {
      pairs = [
        ['i', `install selected (${batchCount})`],
        ['b', 'toggle'],
        ['Esc', 'clear'],
        ['r', 'refresh'],
        ['←→', 'tabs'],
        [':', 'cmds'],
        ['q', 'quit'],
      ];
    } else {
      pairs = [
        ['←→', 'tabs'],
        ['Space', 'details'],
        ['i', 'install'],
        ...(isDiscoverBreakdownEnabled(state) && getSubCategoriesForKind(state?.tabFilter?.discover).length > 0
          ? [['c', 'category']]
          : []),
        ['r', 'refresh'],
        ['g', 'cat'],
        ['s', 'sort'],
        ['V', viewToggleLabel],
        [':', 'cmds'],
        ['q', 'quit'],
      ];
    }
  } else if (tabId === 'doctor') {
    const docList = getListForTab(state, 'doctor');
    const curDoc = docList[state?.selected?.[slot] ?? 0];
    const isManualCur = curDoc?.fixTier === 'manual-guided';
    pairs = [
      ['←→', 'tabs'],
      ['Space', 'details'],
      ...(isManualCur
        ? [
            ...(curDoc?.path ? [['v', 'preview'], ['o', 'open']] : []),
            ['a', 'ask agent'],
          ]
        : [['f', 'fix'], ['a', 'ask agent']]),
      ['r', 'refresh'],
      ['B', 'doctors'],
      ['R', 'report'],
      ['Enter', 'actions'],
      ['V', viewToggleLabel],
      ['q', 'quit'],
    ];
  } else {
    pairs = [['←→', 'tabs'], ['Space', 'details'], ['g', 'section'], ['r', 'refresh'], ['G', 'matrix'], ['b', 'tool'], ['v', 'preview'], ['o', 'open'], ['V', viewToggleLabel], ['q', 'quit']];
  }

  const safeW = Math.max(1, Math.floor(Number(width) || 80));
  const fittedParts = [];
  let usedW = 1; // leading space
  for (let i = 0; i < pairs.length; i++) {
    const [k, lbl] = pairs[i];
    const part = `${theme.keyCap(k)} ${theme.subtle(lbl)}`;
    const partW = visibleLength(part);
    const sepW = fittedParts.length > 0 ? 2 : 0;
    if (fittedParts.length === 0) {
      fittedParts.push(part);
      usedW += partW;
    } else if (usedW + sepW + partW <= safeW) {
      fittedParts.push(part);
      usedW += sepW + partW;
    } else {
      break;
    }
  }
  const hintBar = fittedParts.join('  ');
  const status =
    state?.statusMessage && safeW - usedW >= 6
      ? `  ${theme.accent('·')} ${theme.subtle(sanitizeText(state.statusMessage))}`
      : '';
  return truncateVisible(' ' + hintBar + status, safeW);
}
