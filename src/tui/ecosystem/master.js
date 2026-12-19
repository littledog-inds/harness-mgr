import { activeKey } from '../../keybindings.js';
// Pure Ecosystem section rail and master table panel rendering.

import { buildWindowedPillBar } from '../pill-bar.js';
import path from 'node:path';
import { MIN_WIDTH } from '../layout.js';
import { addEcosystemCells, lspPathText } from '../hover.js';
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
} from '../../ansi.js';
import { formatBytes } from '../../updater.js';
import { hasLargeSkillIssue } from '../skill-size.js';
import { buildShellTable, buildStatuslineTable } from '../ecosystem-tables.js';
import {
  ECOSYSTEM_SECTIONS,
  ECOSYSTEM_SORTS,
  formatCompactScopes,
  formatHarnessLabel,
  formatHarnessShort,
  formatLspVersion,
  formatShortDate,
  formatSkillVersion,
  getSelectedIndex,
  isMcpEntryDisabled,
  resolveSkillDuplicateStatus,
} from './meta.js';
import { buildBaseEcosystemRows, filterBySection, getEcosystemItems } from './rows.js';
import { renderKindBadge, renderMcpMatrixInline, renderRowStatusBadge } from './badges.js';

/**
 * Left Section Rail for wide Ecosystem layout.
 */
export function buildEcosystemSectionRail(state, width, height, hitMap = null) {
  const w = Math.max(6, width);
  const h = Math.max(3, height);
  const innerW = Math.max(4, w - 2);
  const innerH = Math.max(1, h - 2);

  const baseRows = buildBaseEcosystemRows(state);
  const activeSection = state?.tabFilter?.ecosystem || 'all';
  const issueCount = baseRows.filter((r) => r.hasIssue).length;

  const sectionIcons = {
    all: icons.star,
    issues: icons.warn,
    mcp: icons.tabEcosystem || icons.cli,
    skill: icons.star,
    lsp: icons.brand,
    config: icons.ok,
    rule: icons.auto,
    hook: icons.shim,
    shell: icons.cli,
    statusline: icons.ok,
  };

  const compactLabels = {
    all: 'All',
    issues: 'Issues',
    mcp: innerW >= 20 ? 'MCP Servers' : 'MCP',
    skill: 'Skills',
    lsp: 'LSP',
    config: innerW >= 22 ? 'Configs & Auth' : 'Configs',
    rule: innerW >= 26 ? 'Rules & Instructions' : innerW >= 19 ? 'Rules & Instr' : 'Rules',
    hook: innerW >= 22 ? 'Hooks & Plugins' : 'Hooks',
    shell: innerW >= 18 ? 'Shell Profiles' : 'Shell',
    statusline: innerW >= 18 ? 'Statuslines' : 'Status',
  };

  if (hitMap) {
    hitMap.filterPills = [];
    hitMap.ecoGroupBtn = null;
    hitMap.ecoHideBtn = null;
    hitMap.ecoPivotBtn = null;
  }

  const content = [];
  for (let i = 0; i < ECOSYSTEM_SECTIONS.length; i++) {
    const sec = ECOSYSTEM_SECTIONS[i];
    if (sec.id === 'mcp' && content.length < innerH) {
      content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
    }
    if (content.length >= innerH) break;

    const cnt = filterBySection(baseRows, sec.id).length;
    const isAct = sec.id === activeSection;
    if (!cnt && !isAct && sec.id !== 'all') continue;
    const prefix = isAct ? theme.accent(`${icons.pointer} `) : '  ';
    const ic = sectionIcons[sec.id] ? `${sectionIcons[sec.id]} ` : '';
    const lblText = compactLabels[sec.id] || sec.label;

    const cntStr =
      sec.id === 'issues' && cnt > 0
        ? c.bold(theme.warn(String(cnt)))
        : isAct
          ? c.bold(theme.accent(String(cnt)))
          : theme.muted(String(cnt));

    const labelStyled = isAct
      ? c.bold(theme.accent(ic + lblText))
      : sec.id === 'issues' && cnt > 0
        ? theme.warn(ic + lblText)
        : theme.subtle(ic + lblText);

    const maxLeftW = Math.max(3, innerW - visibleLength(cntStr) - 2);
    const leftTxt = truncateVisible(prefix + labelStyled, maxLeftW);
    const gap = Math.max(1, innerW - visibleLength(leftTxt) - visibleLength(cntStr) - 1);
    const line = leftTxt + ' '.repeat(gap) + cntStr + ' ';

    const rowIdx = 4 + content.length;
    if (hitMap) {
      hitMap.filterPills.push({
        tabId: 'ecosystem',
        filterId: sec.id,
        row: rowIdx,
        startCol: 2,
        endCol: w - 1,
      });
    }
    content.push(isAct ? paintSelectedRow(line, innerW) : truncateVisible(line, innerW));
  }

  // Bottom quick controls: [G] Grouped MCP, [H] Hide Unset, [b] Harness Pivot
  const footerRows = 4; // hairline + 3 toggles
  if (innerH - content.length >= footerRows) {
    while (content.length < innerH - footerRows) content.push('');
    content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));

    const groupRow = 4 + content.length;
    const groupLbl = state?.ecosystemGroupedMcp
      ? ` ${theme.keyCap(activeKey(state, 'ecosystem', 'G'))} ${theme.ok('MCP matrix')}`
      : ` ${theme.keyCap(activeKey(state, 'ecosystem', 'G'))} ${theme.muted('MCP flat')}`;
    if (hitMap) hitMap.ecoGroupBtn = { row: groupRow, startCol: 2, endCol: w - 1 };
    content.push(truncateVisible(groupLbl, innerW));

    const hideRow = 4 + content.length;
    const hideLbl = state?.ecosystemHideUnconfigured
      ? ` ${theme.keyCap(activeKey(state, 'ecosystem', 'H'))} ${theme.ok('set only')}`
      : ` ${theme.keyCap(activeKey(state, 'ecosystem', 'H'))} ${theme.muted('hide unset')}`;
    if (hitMap) hitMap.ecoHideBtn = { row: hideRow, startCol: 2, endCol: w - 1 };
    content.push(truncateVisible(hideLbl, innerW));

    const pivotId = state?.ecosystemHarnessPivot || 'all';
    const pivotRow = 4 + content.length;
    const pivotLbl = pivotId !== 'all'
      ? ` ${theme.keyCap(activeKey(state, 'ecosystem', 'b'))} ${theme.accent2(formatHarnessShort(pivotId))}`
      : ` ${theme.keyCap(activeKey(state, 'ecosystem', 'b'))} ${theme.muted('all tools')}`;
    if (hitMap) hitMap.ecoPivotBtn = { row: pivotRow, startCol: 2, endCol: w - 1 };
    content.push(truncateVisible(pivotLbl, innerW));
  }

  const rightTitle = issueCount > 0 ? theme.warn(c.bold(`${icons.warn}${issueCount}`)) : '';
  return renderBox({
    title: theme.subtle('Sections'),
    rightTitle,
    width: w,
    height: h,
    content: content.slice(0, innerH),
    focused: false,
    dimInactive: true,
  });
}

function buildToolbarLine(state, activeSection, innerW, colOffset, hitMap, sortPillStr, sortPillW, skipFilterPills) {
  if (skipFilterPills) {
    const groupedMcp = Boolean(state?.ecosystemGroupedMcp);
    const hideUnconfigured = Boolean(state?.ecosystemHideUnconfigured);
    const pivotId = state?.ecosystemHarnessPivot || 'all';
    const modeParts = [];
    if (groupedMcp) modeParts.push('MCP: matrix');
    if (hideUnconfigured) modeParts.push('set only');
    if (pivotId !== 'all') modeParts.push(`tool: ${formatHarnessLabel(pivotId)}`);
    const leftSummary = ' ' + theme.muted(modeParts.join(' · '));
    const maxLeft = Math.max(4, innerW - sortPillW - 2);
    const truncLeft = truncateVisible(leftSummary, maxLeft);
    const toolGap = Math.max(1, innerW - visibleLength(truncLeft) - sortPillW - 1);
    return truncLeft + ' '.repeat(toolGap) + sortPillStr + ' ';
  }

  const baseRows = buildBaseEcosystemRows(state);
  const shortPillLabels = {
    all: 'All',
    issues: 'Issues',
    mcp: 'MCP',
    skill: 'Skills',
    lsp: 'LSP',
    config: 'Configs',
    rule: 'Rules',
    hook: 'Hooks',
    shell: 'Shell',
    statusline: 'Status',
  };
  const maxPillsW = Math.max(8, innerW - sortPillW - 3);
  const items = [];
  for (const sec of ECOSYSTEM_SECTIONS) {
    const cnt = filterBySection(baseRows, sec.id).length;
    if (!cnt && sec.id !== 'all' && sec.id !== activeSection) continue;
    const lbl = `${shortPillLabels[sec.id] || sec.label} ${cnt}`;
    const rendered = sec.id === activeSection
      ? theme.tabActive(` ${lbl} `)
      : sec.id === 'issues' && cnt > 0
        ? theme.chip(lbl, theme.warn)
        : theme.chip(lbl, theme.subtle);
    items.push({ id: sec.id, rendered, width: visibleLength(rendered) });
  }
  const scroll = state.tabFilterScroll?.ecosystem;
  const bar = buildWindowedPillBar({
    items, activeIndex: items.findIndex((item) => item.id === activeSection),
    manualOffset: scroll?.anchorFilter === activeSection ? scroll.offset : null,
    maxWidth: maxPillsW, startCol: colOffset + 3, isAscii: getIconMode() === 'ascii',
  });
  if (hitMap) {
    hitMap.filterPills = bar.visibleItems.map(({ item, startCol, endCol }) => ({
      tabId: 'ecosystem', filterId: item.id, row: 4, startCol, endCol,
    }));
    hitMap.filterPillArrows = bar.arrows.map((arrow) => ({
      ...arrow, tabId: 'ecosystem', row: 4, anchorFilter: activeSection,
    }));
  }
  const leftPills = ' ' + bar.text;
  const truncLeft = truncateVisible(leftPills, Math.max(4, innerW - sortPillW - 2));
  const toolGap = Math.max(1, innerW - visibleLength(truncLeft) - sortPillW - 1);
  return truncLeft + ' '.repeat(toolGap) + sortPillStr + ' ';
}

function buildMcpTableLayout(avail, groupedMcp) {
  if (groupedMcp) {
    const cellsW = avail - 3;
    const statusW = Math.min(13, Math.max(9, Math.floor(cellsW * 0.20)));
    const transW = avail >= 52 ? 10 : 7;
    const nameW = Math.min(22, Math.max(MIN_WIDTH.name, Math.floor(cellsW * 0.28)));
    const harnessesW = Math.max(6, cellsW - nameW - transW - statusW);
    const formatRow = createTableRowFormatter(avail, [nameW, transW, harnessesW, statusW]);
    return {
      columns: formatRow.columns,
      headerLine: '  ' + theme.muted(formatRow('NAME', 'TRANSPORT', 'HARNESSES', 'STATUS')),
      renderDataRow: (it, isSel) => {
        const g = it.mcpGroup || {};
        const nameStr = sanitizeText(it.name);
        const transText = sanitizeText(g.transport || 'stdio');
        const transStyled = (it.transportMismatch ?? Boolean(g.transportMismatch)) && !it.isDisabled ? theme.warn(transText) : theme.subtle(transText);
        return formatRow(
          isSel ? c.bold(theme.text(nameStr)) : theme.text(nameStr),
          transStyled,
          renderMcpMatrixInline(g, harnessesW),
          renderRowStatusBadge(it, statusW),
        );
      },
    };
  }
  const transW = avail >= 52 ? 10 : 7;
  const harnessW = Math.min(15, Math.max(9, Math.floor(avail * 0.22)));
  const nameW = Math.min(22, Math.max(MIN_WIDTH.name, Math.floor(avail * 0.28)));
  const targetW = Math.max(6, avail - 3 - nameW - transW - harnessW);
  const formatRow = createTableRowFormatter(avail, [nameW, transW, harnessW, targetW]);
  return {
    columns: formatRow.columns,
    headerLine: '  ' + theme.muted(formatRow('NAME', 'TRANSPORT', 'HARNESS', 'TARGET / STATUS')),
    renderDataRow: (it, isSel) => {
      const s = it.mcp || {};
      const nameStr = sanitizeText(it.name);
      const transStr = sanitizeText(s.transport || 'stdio');
      const harnessStr = sanitizeText(s.source || formatHarnessLabel(it.harnessId));
      const targetStr = sanitizeText(s.target || s.command || s.url || '—');
      const isDisabled = Boolean(it.isDisabled || isMcpEntryDisabled(s));
      const targetCell = isDisabled
        ? theme.muted(`${icons.avail} disabled · ${targetStr}`)
        : it.hasIssue
          ? theme.err(`${icons.error} ${targetStr}`)
          : theme.ok(`${icons.ok} `) + theme.muted(targetStr);
      return formatRow(
        isSel ? c.bold(theme.text(nameStr)) : theme.text(nameStr),
        theme.subtle(transStr),
        theme.subtle(harnessStr),
        targetCell,
      );
    },
  };
}

function buildSkillLspTableLayout(avail, activeSection) {
  if (activeSection === 'skill') {
    const nameW = Math.min(28, Math.max(MIN_WIDTH.name, Math.floor(avail * 0.34)));
    const scopesW = Math.min(24, Math.max(12, Math.floor(avail * 0.28)));
    const descW = Math.max(0, avail - 2 - nameW - scopesW);
    const formatRow = createTableRowFormatter(avail, [nameW, scopesW, descW]);
    return {
      columns: formatRow.columns,
      headerLine: '  ' + theme.muted(formatRow('SKILL', 'SCOPES', 'DESCRIPTION')),
      renderDataRow: (it, isSel) => {
        const sk = it.skill || {};
        const nameStr = sanitizeText(it.name);
        const verTag = it.versionLabel || formatSkillVersion(sk);
        const nameStyled = (isSel ? c.bold(theme.text(nameStr)) : theme.text(nameStr)) + (verTag ? ` ${theme.accent2(verTag)}` : '');
        const hasDangling = Boolean(it.hasDanglingSymlink || sk.hasDanglingSymlink || (sk.danglingCount || 0) > 0);
        const symCnt = it.symlinkCount || sk.symlinkCount || 0;
        const dupStatus = resolveSkillDuplicateStatus(it, it.hasIssue);
        const isLarge = Boolean(it.isLargeSkill ?? hasLargeSkillIssue(sk));
        const compactScopes = formatCompactScopes(sk.scopes || []);
        const scopeCell = hasDangling
          ? theme.err(c.bold(`${icons.error} broken symlink`))
          : dupStatus === 'identical'
            ? theme.warn(`${icons.dup} dup (identical)`)
            : isLarge
              ? theme.warn(`${icons.warn} large skill`)
              : dupStatus === 'override'
                ? theme.accent2(`${icons.auto} override (modified)`)
                : symCnt > 0
                  ? theme.ok(`${icons.ok} +${symCnt} symlink${symCnt === 1 ? '' : 's'}`)
                  : theme.accent2(compactScopes);
        const descStr = sanitizeText(sk.description || (hasDangling ? 'Dangling symlink (target missing)' : '—'));
        return formatRow(nameStyled, scopeCell, theme.muted(descStr));
      },
    };
  }
  const statusW = Math.min(13, Math.max(10, Math.floor(avail * 0.20)));
  const showPath = avail >= 66;
  const showVerCol = avail >= 38;
  const showLangCol = avail >= 38;
  const verW = showVerCol ? Math.min(12, Math.max(9, Math.floor(avail * 0.16))) : 0;
  const langW = showLangCol ? Math.min(14, Math.max(9, Math.floor(avail * 0.18))) : 0;
  const nameW = showPath
    ? Math.min(22, Math.max(MIN_WIDTH.name, Math.floor(avail * 0.24)))
    : Math.max(10, avail - 3 - verW - langW - statusW);
  const pathW = showPath ? Math.max(0, avail - 4 - nameW - verW - langW - statusW) : 0;
  const formatRow = createTableRowFormatter(avail, [nameW, verW, langW, pathW, statusW]);
  return {
    columns: formatRow.columns,
    headerLine: '  ' + theme.muted(formatRow('SERVER', 'VERSION', 'LANGUAGE', 'PATH / CONFIG', 'STATUS')),
    renderDataRow: (it, isSel) => {
      const l = it.lsp || {};
      const nameStr = sanitizeText(it.name);
      const verTag = it.versionLabel || formatLspVersion(l);
      const nameStyled =
        (isSel ? c.bold(theme.text(nameStr)) : theme.text(nameStr)) +
        (verW === 0 && verTag ? ` ${theme.accent2(verTag)}` : '');
      const langStr = sanitizeText(l.language || 'LSP');
      const pathText = lspPathText(l) || l.command || '—';
      return formatRow(
        nameStyled,
        verTag ? theme.accent2(verTag) : theme.muted('—'),
        theme.subtle(langStr),
        theme.muted(sanitizeText(pathText)),
        renderRowStatusBadge(it, statusW),
      );
    },
  };
}

function buildSectionTableLayout(avail, activeSection, groupedMcp) {
  if (activeSection === 'mcp') return buildMcpTableLayout(avail, groupedMcp);
  if (activeSection === 'skill' || activeSection === 'lsp') return buildSkillLspTableLayout(avail, activeSection);
  if (activeSection === 'config') {
    const authW = Math.min(11, Math.max(8, Math.floor(avail * 0.18)));
    const cfgW = 12;
    const nameW = Math.min(20, Math.max(MIN_WIDTH.name, Math.floor(avail * 0.28)));
    const filesW = Math.max(6, avail - 3 - nameW - authW - cfgW);
    const formatRow = createTableRowFormatter(avail, [nameW, authW, cfgW, filesW]);
    return {
      columns: formatRow.columns,
      headerLine: '  ' + theme.muted(formatRow('HARNESS', 'AUTH', 'CONFIG', 'FILES')),
      renderDataRow: (it, isSel) => {
        const cfg = it.config || {};
        const cFiles = Array.isArray(cfg.configFiles) ? cfg.configFiles : [];
        const hasAuthSpec = cFiles.some((f) => f.isAuth);
        const authBadge = cfg.hasAuth
          ? theme.ok(`${icons.ok} auth`)
          : hasAuthSpec
            ? theme.muted(`${icons.avail} none`)
            : theme.muted('· n/a');
        const cfgBadge = renderRowStatusBadge(it, cfgW);
        const present = cFiles.filter((f) => f.exists);
        const presentNames = present.length
          ? present.map((f) => (f.isAuth ? `${path.basename(f.path)} [auth]` : path.basename(f.path))).join(', ')
          : (cfg.files || []).map((p) => path.basename(p)).join(', ');
        const filesSummary = present.length
          ? `${present.length}/${cFiles.length || present.length} · ${presentNames}`
          : presentNames || 'none';
        const nameStr = sanitizeText(it.name);
        return formatRow(isSel ? c.bold(theme.text(nameStr)) : theme.text(nameStr), authBadge, cfgBadge, theme.muted(sanitizeText(filesSummary)));
      },
    };
  }
  if (activeSection === 'rule') {
    const sizeW = 9;
    const modW = avail >= 48 ? 11 : 10;
    const fileW = Math.min(28, Math.max(MIN_WIDTH.name, Math.floor(avail * 0.34)));
    const scopeW = Math.max(6, avail - 3 - fileW - sizeW - modW);
    const formatRow = createTableRowFormatter(avail, [fileW, scopeW, sizeW, modW]);
    return {
      columns: formatRow.columns,
      headerLine: '  ' + theme.muted(formatRow('FILE', 'HARNESS / SCOPE', 'SIZE', 'MODIFIED')),
      renderDataRow: (it, isSel) => {
        const r = it.rule || {};
        const fileStr = sanitizeText(r.fileName || it.name);
        const scopeTag = r.scope === 'workspace' ? theme.accent2('workspace') : theme.muted('global');
        const harnessTxt = theme.subtle(sanitizeText(r.harness || formatHarnessLabel(it.harnessId)));
        return formatRow(
          isSel ? c.bold(theme.text(fileStr)) : theme.text(fileStr),
          `${harnessTxt} ${theme.muted('·')} ${scopeTag}`,
          theme.subtle(formatBytes(r.sizeBytes || 0)),
          theme.muted(formatShortDate(r.modifiedAt, r.mtimeMs)),
        );
      },
    };
  }
  if (activeSection === 'hook') {
    const statusW = Math.min(14, Math.max(10, Math.floor(avail * 0.18)));
    const nameW = Math.min(24, Math.max(MIN_WIDTH.name, Math.floor(avail * 0.28)));
    const kindW = Math.min(22, Math.max(10, Math.floor(avail * 0.26)));
    const srcW = Math.max(6, avail - 3 - nameW - kindW - statusW);
    const formatRow = createTableRowFormatter(avail, [nameW, kindW, srcW, statusW]);
    return {
      columns: formatRow.columns,
      headerLine: '  ' + theme.muted(formatRow('NAME', 'KIND / EVENT', 'HARNESS / SCOPE', 'STATUS')),
      renderDataRow: (it, isSel) => {
        const h = it.hook || {};
        const nameStr = sanitizeText(it.name);
        const kindEvent = h.event && h.event !== h.kind ? `${h.kind || 'hook'} · ${h.event}` : h.kind || 'hook';
        const srcStr = sanitizeText(it.source || `${formatHarnessLabel(it.harnessId)} (${h.scope || 'Global'})`);
        return formatRow(isSel ? c.bold(theme.text(nameStr)) : theme.text(nameStr), theme.subtle(sanitizeText(kindEvent)), theme.muted(srcStr), renderRowStatusBadge(it, statusW));
      },
    };
  }
  if (activeSection === 'statusline' || activeSection === 'shell') {
    return (activeSection === 'shell' ? buildShellTable : buildStatuslineTable)(avail, {
      statusBadge: renderRowStatusBadge,
      harnessLabel: formatHarnessLabel,
    });
  }
  const typeW = avail < 60 ? 8 : 9;
  const statusW = Math.min(23, Math.max(14, avail - 46));
  const nameW = Math.min(28, Math.max(MIN_WIDTH.name, avail - 3 - typeW - statusW - 16));
  const srcW = Math.max(6, avail - 3 - typeW - nameW - statusW);
  const formatRow = createTableRowFormatter(avail, [typeW, nameW, srcW, statusW]);
  return {
    columns: formatRow.columns,
    headerLine: '  ' + theme.muted(formatRow('TYPE', 'NAME', 'HARNESS / SOURCE', 'STATUS')),
    renderDataRow: (it, isSel) => {
      const nameStr = sanitizeText(it.name);
      const srcStr = sanitizeText(it.source || '—');
      return formatRow(renderKindBadge(it), isSel ? c.bold(theme.text(nameStr)) : theme.text(nameStr), theme.subtle(srcStr), renderRowStatusBadge(it, statusW));
    },
  };
}

/**
 * Center Master Panel for Ecosystem with dynamic per-section columns.
 */
export function buildEcosystemMasterPanel(state, width, height, hitMap = null, opts = {}) {
  const w = Math.max(10, width);
  const h = Math.max(3, height);
  const colOffset = opts.colOffset || 0;
  const skipFilterPills = Boolean(opts.skipFilterPills);
  const innerW = Math.max(8, w - 2);
  const innerH = Math.max(1, h - 2);

  const activeSection = state?.tabFilter?.ecosystem || 'all';
  const groupedMcp = Boolean(state?.ecosystemGroupedMcp);
  const pivotId = state?.ecosystemHarnessPivot || 'all';
  const activeSecMeta = ECOSYSTEM_SECTIONS.find((s) => s.id === activeSection) || ECOSYSTEM_SECTIONS[0];

  const list = Array.isArray(opts.items) ? opts.items : getEcosystemItems(state);
  const sel = getSelectedIndex(state, list.length, opts);

  const filterBadge = state?.filtering
    ? ` ${theme.accent2(`/${asciiVerbatim(sanitizeText(state.filter || ''))}${getUiGlyphs().cursor}`)}`
    : state?.filter
      ? ` ${theme.accent2(`/${asciiVerbatim(sanitizeText(state.filter))}`)}`
      : '';
  const pivotTitleTag = !skipFilterPills && pivotId !== 'all'
    ? ` ${theme.accent2(`[${formatHarnessShort(pivotId)}]`)}`
    : '';
  const secTitleSuffix = skipFilterPills ? ` · ${activeSecMeta.label}` : '';
  const title = c.bold(theme.accent('Ecosystem' + secTitleSuffix)) + pivotTitleTag + filterBadge;
  const rightTitle = list.length > 0 ? theme.muted(`${sel + 1}/${list.length}`) : theme.muted('0');

  const content = [];
  if (state?.loading) {
    content.push('');
    const sp = theme.accent(
      typeof opts.spinGlyph === 'string' && opts.spinGlyph.length > 0
        ? opts.spinGlyph
        : getSpinnerFrame(state.spinIdx)
    );
    content.push(`  ${sp} ${theme.subtle(sanitizeText(state.statusMessage || 'Scanning ecosystem…'))}`);
    return renderBox({ title, rightTitle, width: w, height: h, content: content.slice(0, innerH), focused: true });
  }

  const sortId = state?.tabSort?.ecosystem || 'type';
  const activeSort = ECOSYSTEM_SORTS.find((s) => s.id === sortId) || ECOSYSTEM_SORTS[0];
  const sortPillStr = theme.chip(`${getIconMode() === 'ascii' ? '^v' : '↕'} ${activeSort.label} [${activeKey(state, 'global', 's')}]`, theme.accent2);
  const sortPillW = visibleLength(sortPillStr);
  content.push(buildToolbarLine(state, activeSection, innerW, colOffset, hitMap, sortPillStr, sortPillW, skipFilterPills));

  const rowCap = Math.max(1, innerH - 3);
  const scrollStart = Math.max(0, Math.min(sel - Math.floor(rowCap / 2), Math.max(0, list.length - rowCap)));
  const visible = list.slice(scrollStart, scrollStart + rowCap);

  if (hitMap) {
    hitMap.sortPill = {
      tabId: 'ecosystem',
      row: 4,
      startCol: colOffset + Math.max(2, w - sortPillW - 1),
      endCol: colOffset + w - 1,
    };
    hitMap.rows = [];
    for (let i = 0; i < visible.length; i++) {
      hitMap.rows.push({
        idx: scrollStart + i,
        row: 7 + i,
        startCol: colOffset + 2,
        endCol: colOffset + w - 1,
      });
    }
  }

  const { columns, headerLine, renderDataRow } = buildSectionTableLayout(innerW - 2, activeSection, groupedMcp);
  content.push(truncateVisible(headerLine, innerW));
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));

  if (list.length === 0) {
    let emptyMsg = 'No ecosystem items found.';
    if (activeSection === 'issues' && !state?.filter) {
      emptyMsg = `${icons.check} No ecosystem issues detected!`;
      content.push(`  ${theme.ok(emptyMsg)}`);
    } else {
      if (activeSection === 'shell') emptyMsg = 'No shell startup profiles detected.';
      if (state?.filter) emptyMsg = `No items matching /${sanitizeText(state.filter)}.`;
      else if (pivotId !== 'all') emptyMsg = `No items wired into ${formatHarnessLabel(pivotId)}.`;
      content.push(`  ${theme.muted(emptyMsg)}`);
    }
  } else {
    for (let i = 0; i < visible.length; i++) {
      const idx = scrollStart + i;
      const it = visible[i];
      const isSel = idx === sel;
      const prefix = isSel ? theme.accent(`${icons.pointer} `) : '  ';
      if (hitMap?.hoverTargets) addEcosystemCells(hitMap, it, activeSection, columns, 7 + i, colOffset + 4, colOffset + w - 1);
      const line = prefix + renderDataRow(it, isSel);
      content.push(isSel ? paintSelectedRow(line, innerW) : truncateVisible(line, innerW));
    }
  }

  const scrollbar = list.length > rowCap ? { offset: scrollStart, visible: rowCap, total: list.length } : null;
  return renderBox({
    title,
    rightTitle,
    width: w,
    height: h,
    content: content.slice(0, innerH),
    focused: true,
    scrollbar,
  });
}
