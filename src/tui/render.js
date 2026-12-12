import os from 'node:os';
import { renderErrorInboxView } from './error-inbox.js';
import { redactBackdropRow } from '../redaction.js';
import { IS_WIN, getPlatformLabel } from '../platform.js';
import { BRACKETED_PASTE_OFF } from './input.js';
import {
  renderCenteredOverlay,
  buildActionMenuModal,
  buildDedupePickerModal,
  buildConfirmModal,
  buildThemeModal,
  buildProcessesModal,
  renderTextModal,
  renderDiffModal,
  renderLogModal,
  renderBugReportModal,
  compositeToastPill,
  buildNoticesModal,
} from './modals.js';
import {
  getDoctorDisplayItems,
  buildDoctorMasterPanel,
  buildDoctorInspectorPanel,
} from './doctor.js';
import {
  getEcosystemItems,
  buildEcosystemSectionRail,
  buildEcosystemMasterPanel,
  buildEcosystemInspectorPanel,
} from './ecosystem.js';
import { SETTINGS_CATEGORIES, buildSettingsModal, settingsCategoryWidth } from './settings.js';
import { buildWelcomeModal } from './welcome.js';
import { buildAboutModal } from './about.js';
import { buildPathShadowModal, PATH_SHADOW_OPTIONS } from './path-shadow.js';
import { buildSkillDriftModal, SKILL_DRIFT_OPTIONS } from './skill-drift.js';
import { buildCommandPaletteItems, buildCommandPaletteModal } from './palette.js';
import { renderBackupModal } from './backup.js';
import { redactSensitiveOutput } from './troubleshoot.js';
import { redactSecretsText } from '../diff.js';
import {
  c,
  theme,
  BOX,
  getSpinnerFrame,
  asciiFold,
  buildAsciiFrame,
  truncateVisible,
  visibleLength,
  stripAnsi,
  renderBox,
  joinHorizontal,
  sanitizeText,
  icons,
  getIconMode,
  getUiGlyphs,
  getTheme,
  formatOscProgress,
  OSC_PROGRESS_CLEAR,
  OSC_TITLE_RESTORE,
} from '../ansi.js';
import { applyDiscoverCategoryLimit } from '../discover.js';
import { getAppVersion } from '../app-version.js';
import { formatBytes } from '../updater.js';
import {
  getCanonicalTabIndex,
  getEffectiveUi,
  getVisibleTabs,
  clampTabIndex,
  getTabId,
  getSpinnerGlyph,
  getTopActiveModal,
} from './state.js';
import {
  getInstalledList,
  canDiffModalOpenDoctor,
  canTextModalOpenDoctor,
  resolveUtilityUpdateStatus,
  getInstalledUnifiedList,
  getDiscoverList,
  getDoctorItems,
  getActionableDoctorSummary,
  shouldShowSimpleDoctorAlert,
  canQuickJumpSimpleDoctor,
  getDesktopList,
  getEcosystemRows,
  applyTabCategoryFilter,
  getListForTab,
} from './lists.js';
import {
  buildDiscoverCategoryRail,
  buildMasterPanel,
  buildInspectorPanel,
  buildFooter,
  renderFooterNotice,
} from './render-panels.js';

export function buildHelpOverlay(totalW, state = null, totalH = 25, meta = null) {
  const safeW = Math.max(40, Math.floor(Number(totalW) || 80));
  const safeH = Math.max(6, Math.floor(Number(totalH) || 25));
  const boxW = Math.min(safeW, Math.max(Math.min(58, safeW), Math.min(98, safeW - 8)));
  const innerW = Math.max(20, boxW - 2);
  const g = getUiGlyphs();
  const verStr = `v${state?.appVersion || getAppVersion()}`;
  const upHint = state?.selfUpdate?.updateAvailable
    ? ` ${g.arrowR} v${state.selfUpdate.latestVersion} available! (Ctrl+U to self-update)`
    : '';
  const effective = getEffectiveUi(state);
  const viewLabel = effective.viewMode === 'full' ? 'Full' : 'Simple';
  const sections = [
    {
      heading: 'Navigation & Views',
      entries: [
        { keys: `${theme.keyCap(g.arrowsLR)} ${theme.keyCap('1-4')} ${theme.keyCap('Tab')}`, desc: `Switch visible tabs (${viewLabel} View)` },
        { keys: `${theme.keyCap('V')}`, desc: 'Toggle Simple / Full View (tabs, chips & inspector)' },
        { keys: `${theme.keyCap('Space')} / ${theme.keyCap('I')}`, desc: 'Inspect selected item details popup' },
        { keys: `${theme.keyCap('P')} / ${theme.keyCap(',')}`, desc: "Open Preferences (view, tabs, Welcome & What's New)" },
        { keys: `${theme.keyCap(':')} / ${theme.keyCap('Ctrl+P')}`, desc: 'Command Palette (includes hidden tabs & Welcome)' },
        { keys: `${theme.keyCap(g.arrowsUD)} ${theme.keyCap('PgUp/Dn')} ${theme.keyCap('j k')}`, desc: `Move selection (${theme.keyCap('Home')} / ${theme.keyCap('End')})` },
        { keys: `${theme.keyCap('g')} ${theme.keyCap('s')} ${theme.keyCap('/')}`, desc: 'Category filter / Sort / Live search' },
        { keys: `${theme.keyCap('Enter')} ${theme.keyCap('[ ]')} ${theme.keyCap('v')}`, desc: 'Actions menu / Scroll Inspector / Preview notes' },
        { keys: `${theme.keyCap('t')} ${theme.keyCap('N')} ${theme.keyCap('M')} ${theme.keyCap('n')} ${theme.keyCap('m')}`, desc: 'Theme / Notices / RAM / Icons / Mouse' },
        { keys: `${theme.keyCap('Ctrl+U')} ${theme.keyCap('!')} ${theme.keyCap('Ctrl+B')} ${theme.keyCap('?')} ${theme.keyCap('q')}`, desc: 'Update / Bug+Diag / Help / Quit' },
        { keys: `${theme.keyCap('r')} / ${theme.keyCap('R')}`, desc: 'Refresh selected item / Refresh everything (bypass caches)' },
      ],
    },
    {
      heading: `Installed ${g.sep} Discover ${g.sep} Doctor ${g.sep} Ecosystem`,
      entries: [
        { keys: `${theme.keyCap('u')} / ${theme.keyCap('U')} ${theme.keyCap('b')} ${theme.keyCap('B')} ${theme.keyCap('X')}`, desc: 'Update / Update ALL / Batch select / Outdated / Uninstall' },
        { keys: `${theme.keyCap('l')} ${theme.keyCap('a')} ${theme.keyCap('x')} ${theme.keyCap('p')} ${theme.keyCap('d')}`, desc: 'Launch / Toggle apps / Dupes / PATH / Doctor' },
        { keys: `${theme.keyCap('w')} ${theme.keyCap('S')}`, desc: `WSL scan / Stop VM (Installed ${g.arrowR} WSL)` },
        { keys: `${theme.keyCap('i')} ${theme.keyCap('o')} ${theme.keyCap('b')}/${theme.keyCap('B')} ${theme.keyCap('H')} ${theme.keyCap('L')}`, desc: 'Install / Web / Batch / Hide / Limit (Discover)' },
        { keys: `${theme.keyCap('f')} ${theme.keyCap('F')} ${theme.keyCap('K')} ${theme.keyCap('O')} ${theme.keyCap('B')} ${theme.keyCap('c')}`, desc: 'Fix / All / Cache prune / Clean .old / Doctors / Copy report' },
        { keys: `${theme.keyCap('G')} ${theme.keyCap('H')} ${theme.keyCap('b')} ${theme.keyCap('f')}`, desc: 'Group MCP / Hide uncfg / Tool pivot / Skill drift (Ecosystem)' },
      ],
    },
  ];

  const indent = '   ';
  const gutter = '  ';
  const maxKeyLen = Math.max(
    0,
    ...sections.flatMap((sec) => sec.entries.map((entry) => visibleLength(entry.keys)))
  );
  const maxKeyColW = Math.max(12, innerW - indent.length - gutter.length - 30);
  const keyColW = Math.min(maxKeyLen, maxKeyColW);
  const descCol = indent.length + keyColW + gutter.length;
  const descPad = ' '.repeat(descCol);

  const rawRows = [
    '',
    ` ${c.bold(theme.accent(`Harness Manager ${verStr}`))}${upHint ? theme.warn(upHint) : theme.muted(` ${g.sep} github.com/littledog-inds/harness-mgr`)}`,
    '',
  ];
  for (const sec of sections) {
    rawRows.push(` ${c.bold(theme.accent(sec.heading))}`);
    for (const entry of sec.entries) {
      const keyW = visibleLength(entry.keys);
      if (keyW <= keyColW) {
        rawRows.push(`${indent}${entry.keys}${' '.repeat(keyColW - keyW)}${gutter}${entry.desc}`);
      } else {
        rawRows.push(`${indent}${entry.keys}`, `${descPad}${entry.desc}`);
      }
    }
    rawRows.push('');
  }
  const rows = rawRows.map((row) => (row ? truncateVisible(row, innerW) : ''));

  const cappedH = Math.min(safeH, Math.min(28, Math.max(12, safeH)));
  const boxH = Math.min(cappedH, rows.length + 4);
  const innerH = Math.max(4, boxH - 2);
  const listH = Math.max(2, innerH - 2);
  const maxScroll = Math.max(0, rows.length - listH);
  const scrollOff = Math.max(0, Math.min(Math.floor(Number(state?.helpScroll) || 0), maxScroll));
  if (meta && typeof meta === 'object') {
    meta.maxScroll = maxScroll;
  }
  const visibleRows = rows.slice(scrollOff, scrollOff + listH);
  while (visibleRows.length < listH) visibleRows.push('');
  visibleRows.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
  const scrollPart = maxScroll > 0 ? `${theme.keyCap(g.arrowsUD)} ${theme.subtle('scroll')}  ` : '';
  const scrollPartShort = maxScroll > 0 ? `${theme.keyCap(g.arrowsUD)} ` : '';
  const helpFooterCandidates = [
    ` ${scrollPart}${theme.keyCap('a')} ${theme.accent2('About')}  ${theme.keyCap('B')} ${theme.accent2('bug report')}  ${theme.keyCap('Esc')}/${theme.keyCap('?')} ${theme.subtle('close')}`,
    ` ${scrollPart}${theme.keyCap('a')} ${theme.accent2('About')}  ${theme.keyCap('B')} ${theme.accent2('bug')}  ${theme.keyCap('Esc')} ${theme.subtle('close')}`,
    ` ${scrollPartShort}${theme.keyCap('a')} ${theme.accent2('About')} ${theme.keyCap('B')} ${theme.accent2('bug')} ${theme.keyCap('Esc')} ${theme.subtle('close')}`,
  ];
  const helpFooter =
    helpFooterCandidates.find((cand) => visibleLength(cand) <= innerW) ||
    helpFooterCandidates[helpFooterCandidates.length - 1];
  visibleRows.push(truncateVisible(helpFooter, innerW));

  const rightTitle =
    maxScroll > 0
      ? theme.muted(`${scrollOff + 1}-${Math.min(rows.length, scrollOff + listH)}/${rows.length}`)
      : theme.muted(verStr);

  return renderBox({
    title: c.bold(theme.accent('Keyboard Shortcuts')),
    rightTitle,
    width: boxW,
    height: boxH,
    content: visibleRows,
    focused: true,
    scrollbar: maxScroll > 0 ? { offset: scrollOff, visible: listH, total: rows.length } : null,
  });
}

function buildSmallTerminalFrame(physW, physH) {
  const w = Math.max(1, Math.floor(physW));
  const h = Math.max(1, Math.floor(physH));
  const g = getUiGlyphs();
  if (w >= 28 && h >= 7) {
    const boxW = Math.min(w, 48);
    const boxH = Math.min(h, 7);
    const innerW = Math.max(4, boxW - 2);
    const body = [
      truncateVisible(` ${theme.subtle('Current:')} ${c.bold(theme.warn(`${w}${g.times}${h}`))}   ${theme.subtle('Min:')} ${theme.ok(`60${g.times}18`)}`, innerW),
      truncateVisible(` ${theme.muted('Resize terminal to view Harness Manager.')}`, innerW),
      truncateVisible(` ${theme.keyCap('q')} ${theme.subtle('or')} ${theme.keyCap('Ctrl+C')} ${theme.subtle('to quit')}`, innerW),
    ];
    const box = renderBox({
      title: c.bold(theme.warn('Terminal Too Small')),
      width: boxW,
      height: boxH,
      content: body.slice(0, Math.max(1, boxH - 2)),
      focused: true,
    });
    const centered = renderCenteredOverlay(w, h, box);
    return centered
      .slice(0, h)
      .map((line) => truncateVisible(line, w))
      .join('\n');
  }
  const compact = [
    theme.warn(c.bold(`Too small (${w}x${h})`)),
    theme.subtle('Min: 60x18'),
    theme.muted('Resize or [q]/Ctrl+C'),
  ];
  return compact
    .slice(0, h)
    .map((line) => truncateVisible(line, w))
    .join('\n');
}

const VERIFIED_CURRENT_STATUSES = new Set(['up-to-date', 'ahead']);

export function buildTerminalRestoreSequence({ oscTitleEnabled = false, oscProgressEnabled = false } = {}) {
  const oscSuffix =
    (oscProgressEnabled ? OSC_PROGRESS_CLEAR : '') + (oscTitleEnabled ? OSC_TITLE_RESTORE : '');
  return `${BRACKETED_PASTE_OFF}\x1b[?1000l\x1b[?1006l\x1b[?25h\x1b[?1049l${oscSuffix}`;
}

/**
 * Diff consecutive rendered frames when terminal dimensions match and a full redraw wasn't requested.
 * Emits only modified rows using cursor positioning (`\x1b[<row>;1H`), SGR reset (`\x1b[0m`), and
 * line clear (`\x1b[K`) wrapped in synchronized output (`\x1b[?2026h`...`\x1b[?2026l`).
 * Always emits a full-frame write when `fullRedraw` is true, no previous frame exists, or dimensions changed.
 */
export function buildFrameDiffPayload(prevState, nextFrame, cols, rows, { fullRedraw = false } = {}) {
  const frameStr = typeof nextFrame === 'string' ? nextFrame : String(nextFrame ?? '');
  const nextLines = frameStr.split('\n');
  const nextState = { lines: nextLines, cols, rows };
  const dimsMatch =
    Boolean(prevState) &&
    Array.isArray(prevState.lines) &&
    prevState.cols === cols &&
    prevState.rows === rows;

  if (fullRedraw || !dimsMatch) {
    return {
      output: '\x1b[?2026h\x1b[H\x1b[2J' + frameStr + '\x1b[?2026l',
      fullRedraw: true,
      changedRows: nextLines.length,
      nextState,
    };
  }

  const prevLines = prevState.lines;
  const rowCount = Math.max(prevLines.length, nextLines.length);
  const parts = [];
  let changedRows = 0;
  for (let i = 0; i < rowCount; i++) {
    const prevRow = i < prevLines.length ? prevLines[i] : '';
    const nextRow = i < nextLines.length ? nextLines[i] : '';
    if (prevRow !== nextRow) {
      changedRows += 1;
      // Clear full line BEFORE writing replacement so full-width rows (pending autowrap on last cell) never lose their right border to CSI K.
      parts.push(`\x1b[${i + 1};1H\x1b[0m\x1b[K${nextRow}\x1b[0m`);
    }
  }

  if (changedRows === 0) {
    return {
      output: '',
      fullRedraw: false,
      changedRows: 0,
      nextState,
    };
  }

  return {
    output: '\x1b[?2026h' + parts.join('') + '\x1b[?2026l',
    fullRedraw: false,
    changedRows,
    nextState,
  };
}

export function scrubRedactedCopyText(text, opts = {}) {
  // Reuse the existing shared output + secret redactors (same stack as diffModal copy),
  // preserving homeDir and truncatedHead fail-closed handling.
  return redactSecretsText(
    redactSensitiveOutput(text, {
      homeDir: opts.homeDir,
      truncatedHead: Boolean(opts.truncatedHead),
    })
  );
}

export function buildRedactedModalText(modal, opts = {}) {
  const rawJoined = Array.isArray(modal?.lines)
    ? modal.lines.map((entry) => String(entry ?? '')).join('\n')
    : typeof modal?.lines === 'string'
      ? modal.lines
      : '';
  if (!rawJoined) return '';
  // Apply truncation-aware redaction first, then standalone JWT/secret scrubbers.
  const flat = scrubRedactedCopyText(rawJoined, {
    homeDir: opts.homeDir,
    truncatedHead: Boolean(modal?.truncatedHead),
  }).split('\n');
  while (flat.length > 0 && flat[flat.length - 1] === '') {
    flat.pop();
  }
  return flat.join('\n');
}

const DETAIL_COPY_STRUCTURAL_KEYS = new Set([
  'id',
  'key',
  'kind',
  'itemKind',
  'discoverKind',
  'updateStatus',
  'health',
  'status',
  'severity',
  'arch',
  'hostArch',
  'archStatus',
  'duplicateStatus',
  'transport',
  'harnessId',
  'scope',
  'scopes',
  'skillCategory',
  'subCategory',
  'state',
]);

const DETAIL_COPY_WRAPPED_KEYS = new Set(['description', 'healthNote', 'healthDetail', 'detail', 'archNote']);

function redactDetailCopyValue(value, homeDir, stats, seen = new WeakMap(), propKey = null) {
  if (typeof value === 'string') {
    const out =
      propKey && DETAIL_COPY_STRUCTURAL_KEYS.has(propKey)
        ? value
        : scrubRedactedCopyText(value, { homeDir });
    // Size copy width from single-line kvRow fields (paths/URLs/commands), not multi-paragraph wrapped prose,
    // so a 200 KiB description wraps cleanly instead of allocating a 200k-column box.
    if (!propKey || !DETAIL_COPY_WRAPPED_KEYS.has(propKey)) {
      for (const seg of out.split('\n')) {
        const len = visibleLength(seg);
        if (len > stats.maxLen) stats.maxLen = len;
      }
    }
    return out;
  }
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const arr = [];
    seen.set(value, arr);
    for (const entry of value) {
      arr.push(redactDetailCopyValue(entry, homeDir, stats, seen, null));
    }
    return arr;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const out = {};
  seen.set(value, out);
  for (const [k, v] of Object.entries(value)) {
    out[k] = redactDetailCopyValue(v, homeDir, stats, seen, k);
  }
  return out;
}

export function buildDetailPopupPlainText(state, opts = {}) {
  const safeTab = clampTabIndex(state?.tab, state);
  const renderState = safeTab === state?.tab ? state : { ...state, tab: safeTab };
  const activeTabId = getTabId(safeTab, renderState);
  const activeSlot = getCanonicalTabIndex(activeTabId);
  const stats = { maxLen: 0 };

  let rawSelectedItem = null;
  let hasPopupFooter = true;
  if (activeTabId === 'doctor') {
    const docItems = getDoctorDisplayItems(renderState);
    const docSelIdx = Math.max(0, Math.min(renderState.selected?.[activeSlot] || 0, Math.max(0, docItems.length - 1)));
    rawSelectedItem = docItems[docSelIdx] || null;
  } else if (activeTabId === 'ecosystem') {
    const ecoItems = getEcosystemItems(renderState);
    const ecoSelIdx = Math.max(0, Math.min(renderState.selected?.[activeSlot] || 0, Math.max(0, ecoItems.length - 1)));
    rawSelectedItem = ecoItems[ecoSelIdx] || null;
  } else {
    const list = getListForTab(renderState, activeTabId);
    hasPopupFooter = list.length > 0;
    const sel = list.length > 0 ? Math.max(0, Math.min(renderState.selected?.[activeSlot] ?? 0, list.length - 1)) : 0;
    rawSelectedItem = list[sel] || null;
  }

  // Redact every complete logical field BEFORE any line wrapping or column truncation so secrets
  // split across wrap boundaries can never survive unredacted, and size width above the longest field
  // (including Windows extended-length paths) so kvRow never clips values with an ellipsis.
  const safeSelectedItem = rawSelectedItem
    ? redactDetailCopyValue(rawSelectedItem, opts.homeDir, stats)
    : null;
  const copyW = Math.min(32768, Math.max(80, Math.floor(Number(opts.width) || Math.max(240, stats.maxLen + 64))));
  const initialH = Math.max(40, Math.floor(Number(opts.height) || 40));
  const popupState = { ...renderState, inspectorScroll: 0 };

  const renderAtHeight = (targetH) => {
    const popupMeta = { inspectorMaxScroll: 0, maxScroll: 0 };
    let popupLines;
    if (activeTabId === 'doctor') {
      popupLines = buildDoctorInspectorPanel(popupState, safeSelectedItem, copyW, targetH, popupMeta, {
        isPopup: true,
      });
    } else if (activeTabId === 'ecosystem') {
      popupLines = buildEcosystemInspectorPanel(popupState, safeSelectedItem, copyW, targetH, popupMeta, {
        isPopup: true,
      });
    } else {
      popupLines = buildInspectorPanel(popupState, copyW, targetH, {
        isPopup: true,
        meta: popupMeta,
        itemOverride: safeSelectedItem,
        unclipped: true,
      });
    }
    const overflow = Math.max(Number(popupMeta.maxScroll) || 0, Number(popupMeta.inspectorMaxScroll) || 0);
    return { popupLines, overflow };
  };

  let rendered = renderAtHeight(initialH);
  if (rendered.overflow > 0) {
    rendered = renderAtHeight(initialH + rendered.overflow + 10);
  }
  const { popupLines } = rendered;
  if (!Array.isArray(popupLines) || popupLines.length < 3) return '';

  // Drop top/bottom box borders and the 2-line popup shortcut footer (`sep` + key hints) when present
  const bodyEnd = hasPopupFooter ? Math.max(1, popupLines.length - 3) : popupLines.length - 1;
  const rawBody = [];
  for (let i = 1; i < bodyEnd; i++) {
    const plain = stripAnsi(String(popupLines[i] ?? ''));
    const inner = plain.length >= 2 ? plain.slice(1, -1) : plain;
    const trimmedRight = inner.trimEnd();
    const unpadded = trimmedRight.startsWith(' ') ? trimmedRight.slice(1) : trimmedRight;
    const normalized = /^[─-]{10,}$/.test(unpadded) ? '─'.repeat(40) : unpadded;
    rawBody.push(normalized);
  }
  while (rawBody.length > 0 && rawBody[rawBody.length - 1] === '') {
    rawBody.pop();
  }
  if (rawBody.length === 0) return '';
  return scrubRedactedCopyText(rawBody.join('\n'), { homeDir: opts.homeDir });
}

export function buildTerminalTabTitle(state) {
  const title = composeTerminalTabTitle(state);
  return getIconMode() === 'ascii' ? asciiFold(title) : title;
}

function composeTerminalTabTitle(state) {
  if (state?.modal?.running) {
    const title = sanitizeText(state.modal.title || '').trim() || 'Running';
    return `hm · ${title}`;
  }
  if (state?.loading || state?.busy) {
    const status = sanitizeText(state.statusMessage || '').trim() || 'Scanning…';
    return `hm · ${status}`;
  }
  const installed = (state?.harnesses || []).filter((h) => h && h.installed && !h.ignored);
  const harnessUpdates = installed.filter((h) => h.updateStatus === 'outdated').length;
  const utilUpdates = (state?.utilities || []).filter(
    (u) => u && u.installed && !u.ignored && resolveUtilityUpdateStatus(u) === 'outdated'
  ).length;
  const updates = harnessUpdates + utilUpdates;
  const repairs = installed.filter((h) => h.updateStatus === 'needs-repair' || h.health === 'needs-repair').length;
  const parts = [];
  if (updates > 0) parts.push(`${updates} update${updates === 1 ? '' : 's'}`);
  if (repairs > 0) parts.push(`${repairs} repair${repairs === 1 ? '' : 's'}`);
  if (parts.length > 0) return `hm · ${parts.join(', ')}`;
  const verifiedCount = installed.filter((h) => VERIFIED_CURRENT_STATUSES.has(h.updateStatus)).length;
  const unknownCount = installed.filter((h) => !h.updateStatus || h.updateStatus === 'unknown').length;
  if (unknownCount === 0 && verifiedCount > 0) return 'hm · up to date';
  return 'hm';
}

export function buildTerminalProgressSequence(state) {
  const reducedMotion = Boolean(getEffectiveUi(state).reducedMotion);
  if (state?.modal?.running) {
    if (Number.isFinite(state.modal.progressPct)) {
      return formatOscProgress('normal', state.modal.progressPct);
    }
    return formatOscProgress('indeterminate', 0, { reducedMotion });
  }
  if (state?.modal?.done && !state.modal.ok && !state.modal.cancelled) {
    return formatOscProgress('error', 100);
  }
  if (state?.loading || state?.busy) {
    return formatOscProgress('indeterminate', 0, { reducedMotion });
  }
  return formatOscProgress('clear');
}

const SHORT_TAB_LABELS = { installed: 'Inst', discover: 'Disc', doctor: 'Doc', ecosystem: 'Eco' };

/**
 * Build the tab strip so the active tab always stays on screen (#371).
 * Tries progressively more compact forms (drop icons -> drop counts -> short labels) and, as a
 * last resort, scrolls a window of tabs around the active one with overflow markers.
 * Returns `{ text, hits, level }` where `hits` are 1-based column spans of the rendered tabs.
 */
export function buildTabStrip(visibleTabs, counts, activeIdx, maxW, opts = {}) {
  const tabs = Array.isArray(visibleTabs) ? visibleTabs : [];
  const budget = Math.max(0, Math.floor(Number(maxW) || 0));
  const isAscii = Boolean(opts.isAscii);
  const sepText = ` ${BOX.v} `;
  const sepW = visibleLength(sepText);
  const sep = theme.border(sepText);

  const segment = (t, i, { withIcon, withCount, short }) => {
    const ic = withIcon && icons[t.iconKey] ? `${icons[t.iconKey]} ` : '';
    const tempMark = t.temp ? (isAscii ? '*' : '·') : '';
    const name = short ? SHORT_TAB_LABELS[t.id] || String(t.label).slice(0, 4) : t.label;
    const count = withCount ? ` ${counts?.[i] ?? 0}` : '';
    if (i === activeIdx) return theme.tabActive(` ${t.num} ${ic}${name}${tempMark}${count} `);
    return ` ${theme.muted(t.num)} ${ic ? theme.accent2(ic) : ''}${theme.subtle(name)}${tempMark ? theme.accent(tempMark) : ''}${count ? theme.muted(count) : ''} `;
  };
  const layout = (segs, firstIdx = 0, lead = ' ', tail = '') => {
    const hits = [];
    let col = visibleLength(lead) + 1;
    segs.forEach((seg, k) => {
      const w = visibleLength(seg);
      hits.push({ tabIdx: firstIdx + k, startCol: col, endCol: col + w - 1 });
      col += w + sepW;
    });
    return { text: lead + segs.join(sep) + tail, hits };
  };

  const forms = [
    ...(opts.showIcons ? [{ withIcon: true, withCount: true, short: false }] : []),
    { withIcon: false, withCount: true, short: false },
    { withIcon: false, withCount: false, short: false },
    { withIcon: false, withCount: true, short: true },
    { withIcon: false, withCount: false, short: true },
  ];
  let segs = [];
  for (let level = 0; level < forms.length; level++) {
    segs = tabs.map((t, i) => segment(t, i, forms[level]));
    const built = layout(segs);
    if (visibleLength(built.text) <= budget) return { ...built, level };
  }

  // Scroll: most compact segments, windowed around the active tab.
  const active = Math.max(0, Math.min(tabs.length - 1, activeIdx));
  const widths = segs.map((seg) => visibleLength(seg));
  const moreL = isAscii ? '< ' : '‹ ';
  const moreR = isAscii ? ' >' : ' ›';
  const fits = (lo, hi) => {
    let w = 1 + (lo > 0 ? 2 : 0) + (hi < tabs.length - 1 ? 2 : 0) + sepW * (hi - lo);
    for (let i = lo; i <= hi; i++) w += widths[i];
    return w <= budget;
  };
  let lo = active;
  let hi = active;
  for (let grew = true; grew; ) {
    grew = false;
    if (hi < tabs.length - 1 && fits(lo, hi + 1)) {
      hi++;
      grew = true;
    }
    if (lo > 0 && fits(lo - 1, hi)) {
      lo--;
      grew = true;
    }
  }
  const lead = ' ' + (lo > 0 ? theme.muted(moreL) : '');
  const tail = hi < tabs.length - 1 ? theme.muted(moreR) : '';
  let built = layout(segs.slice(lo, hi + 1), lo, lead, tail);
  // Too tight even for the overflow markers: show the active tab alone, clipped only as a last resort.
  if (visibleLength(built.text) > budget) built = layout([segs[active]], active);
  if (visibleLength(built.text) > budget) {
    return {
      text: truncateVisible(built.text, budget),
      hits: budget >= 2 ? [{ tabIdx: active, startCol: 2, endCol: budget }] : [],
      level: forms.length,
    };
  }
  return { ...built, level: forms.length };
}

/**
 * #371: with `Inspector Layout: Auto`, a stacked Inspector on a short terminal (< 22 rows) starves
 * the list to 2-3 rows, so the list stays full-height and [Space] opens the detail popup instead.
 * An explicit `split`/`popup` preference is always honoured.
 */
export function resolveInspectorPopup(renderState, effectiveUi, W, bodyH) {
  if (effectiveUi?.inspectorMode === 'popup') return true;
  const explicit = renderState?.config?.ui?.inspectorMode;
  if (explicit === 'split' || explicit === 'popup') return false;
  return W < 104 && bodyH < 19;
}

/** Stacked Inspector height; 7 rows is the least that still fits its title, a detail row, and the action hints. */
function stackedInspectorHeight(bodyH) {
  return Math.min(10, Math.max(7, Math.floor(bodyH * 0.36)));
}

function buildMainBodyLines(renderState, safeTab, W, bodyH, effectiveUi, isAscii, hitMap) {
  const bodyLines = [];
  const activeTabId = getTabId(safeTab, renderState);
  const activeSlot = getCanonicalTabIndex(activeTabId);
  const isPopupInspector = resolveInspectorPopup(renderState, effectiveUi, W, bodyH);
  const panelSpinGlyph = effectiveUi.reducedMotion
    ? isAscii
      ? '.'
      : '…'
    : getSpinnerFrame(renderState.spinIdx);

  if (activeTabId === 'discover' && W >= 100) {
    const railW = 19;
    if (isPopupInspector) {
      const listW = W - railW - 1;
      const railBox = buildDiscoverCategoryRail(renderState, railW, bodyH, hitMap);
      const listBox = buildMasterPanel(renderState, listW, bodyH, hitMap, {
        colOffset: railW + 1,
        skipFilterPills: true,
        skipSubCategoryBar: true,
      });
      bodyLines.push(...joinHorizontal(railBox, listBox, 1));
    } else {
      const rightW = Math.min(40, Math.max(28, Math.floor(W * 0.32)));
      const midW = W - railW - rightW - 2;
      const railBox = buildDiscoverCategoryRail(renderState, railW, bodyH, hitMap);
      const midBox = buildMasterPanel(renderState, midW, bodyH, hitMap, {
        colOffset: railW + 1,
        skipFilterPills: true,
        skipSubCategoryBar: true,
      });
      const inspMeta = { maxScroll: 0 };
      const rightBox = buildInspectorPanel(renderState, rightW, bodyH, { meta: inspMeta });
      if (hitMap) {
        hitMap.inspectorBounds = { startCol: railW + midW + 3, endCol: W, startRow: 3, endRow: 2 + bodyH };
        hitMap.inspectorMaxScroll = Math.max(0, Math.floor(Number(inspMeta.maxScroll) || 0));
      }
      bodyLines.push(...joinHorizontal(joinHorizontal(railBox, midBox, 1), rightBox, 1));
    }
  } else if (activeTabId === 'ecosystem' && W >= 108) {
    const railW = 21;
    const ecoItems = getEcosystemItems(renderState);
    const ecoSelIdx = Math.max(0, Math.min(renderState.selected?.[activeSlot] || 0, Math.max(0, ecoItems.length - 1)));
    const ecoSelected = ecoItems[ecoSelIdx] || null;
    if (isPopupInspector) {
      const listW = W - railW - 1;
      const railBox = buildEcosystemSectionRail(renderState, railW, bodyH, hitMap);
      const listBox = buildEcosystemMasterPanel(renderState, listW, bodyH, hitMap, {
        colOffset: railW + 1,
        skipFilterPills: true,
        items: ecoItems,
        selectedIndex: ecoSelIdx,
        spinGlyph: panelSpinGlyph,
      });
      bodyLines.push(...joinHorizontal(railBox, listBox, 1));
    } else {
      const rightW = Math.min(42, Math.max(32, Math.floor(W * 0.33)));
      const midW = W - railW - rightW - 2;
      const railBox = buildEcosystemSectionRail(renderState, railW, bodyH, hitMap);
      const midBox = buildEcosystemMasterPanel(renderState, midW, bodyH, hitMap, {
        colOffset: railW + 1,
        skipFilterPills: true,
        items: ecoItems,
        selectedIndex: ecoSelIdx,
        spinGlyph: panelSpinGlyph,
      });
      const rightBox = buildEcosystemInspectorPanel(renderState, ecoSelected, rightW, bodyH, hitMap);
      if (hitMap) {
        hitMap.inspectorBounds = { startCol: railW + midW + 3, endCol: W, startRow: 3, endRow: 2 + bodyH };
      }
      bodyLines.push(...joinHorizontal(joinHorizontal(railBox, midBox, 1), rightBox, 1));
    }
  } else if (activeTabId === 'ecosystem') {
    const ecoItems = getEcosystemItems(renderState);
    const ecoSelIdx = Math.max(0, Math.min(renderState.selected?.[activeSlot] || 0, Math.max(0, ecoItems.length - 1)));
    const ecoSelected = ecoItems[ecoSelIdx] || null;
    if (isPopupInspector) {
      const box = buildEcosystemMasterPanel(renderState, W, bodyH, hitMap, {
        skipFilterPills: false,
        items: ecoItems,
        selectedIndex: ecoSelIdx,
        spinGlyph: panelSpinGlyph,
      });
      bodyLines.push(...box);
    } else if (W >= 104) {
      const rightW = Math.min(48, Math.max(36, Math.floor(W * 0.37)));
      const leftW = W - rightW - 1;
      const leftBox = buildEcosystemMasterPanel(renderState, leftW, bodyH, hitMap, {
        skipFilterPills: false,
        items: ecoItems,
        selectedIndex: ecoSelIdx,
        spinGlyph: panelSpinGlyph,
      });
      const rightBox = buildEcosystemInspectorPanel(renderState, ecoSelected, rightW, bodyH, hitMap);
      if (hitMap) {
        hitMap.inspectorBounds = { startCol: leftW + 2, endCol: W, startRow: 3, endRow: 2 + bodyH };
      }
      bodyLines.push(...joinHorizontal(leftBox, rightBox, 1));
    } else {
      const inspH = stackedInspectorHeight(bodyH);
      const masterH = Math.max(6, bodyH - inspH);
      const masterLines = buildEcosystemMasterPanel(renderState, W, masterH, hitMap, {
        skipFilterPills: false,
        items: ecoItems,
        selectedIndex: ecoSelIdx,
        spinGlyph: panelSpinGlyph,
      });
      bodyLines.push(...masterLines);
      bodyLines.push(...buildEcosystemInspectorPanel(renderState, ecoSelected, W, inspH, hitMap));
      if (hitMap) {
        hitMap.inspectorBounds = { startCol: 1, endCol: W, startRow: 3 + masterH, endRow: 2 + bodyH };
      }
    }
  } else if (activeTabId === 'doctor') {
    const docItems = getDoctorDisplayItems(renderState);
    const docSelIdx = Math.max(0, Math.min(renderState.selected?.[activeSlot] || 0, Math.max(0, docItems.length - 1)));
    const docSelected = docItems[docSelIdx] || null;
    const docRenderState = { ...renderState, selected: docSelIdx };
    if (isPopupInspector) {
      bodyLines.push(...buildDoctorMasterPanel(docRenderState, W, bodyH, hitMap, { spinGlyph: panelSpinGlyph }));
    } else if (W >= 104) {
      const rightW = Math.min(48, Math.max(36, Math.floor(W * 0.37)));
      const leftW = W - rightW - 1;
      const leftBox = buildDoctorMasterPanel(docRenderState, leftW, bodyH, hitMap, { spinGlyph: panelSpinGlyph });
      const rightBox = buildDoctorInspectorPanel(renderState, docSelected, rightW, bodyH, hitMap);
      if (hitMap) {
        hitMap.inspectorBounds = { startCol: leftW + 2, endCol: W, startRow: 3, endRow: 2 + bodyH };
      }
      bodyLines.push(...joinHorizontal(leftBox, rightBox, 1));
    } else {
      const inspH = stackedInspectorHeight(bodyH);
      const masterH = Math.max(6, bodyH - inspH);
      bodyLines.push(...buildDoctorMasterPanel(docRenderState, W, masterH, hitMap, { spinGlyph: panelSpinGlyph }));
      bodyLines.push(...buildDoctorInspectorPanel(renderState, docSelected, W, inspH, hitMap));
      if (hitMap) {
        hitMap.inspectorBounds = { startCol: 1, endCol: W, startRow: 3 + masterH, endRow: 2 + bodyH };
      }
    }
  } else if (isPopupInspector) {
    bodyLines.push(...buildMasterPanel(renderState, W, bodyH, hitMap));
  } else if (W >= 104) {
    const rightW = Math.min(48, Math.max(36, Math.floor(W * 0.37)));
    const leftW = W - rightW - 1;
    const leftBox = buildMasterPanel(renderState, leftW, bodyH, hitMap);
    const inspMeta = { maxScroll: 0 };
    const rightBox = buildInspectorPanel(renderState, rightW, bodyH, { meta: inspMeta });
    if (hitMap) {
      hitMap.inspectorBounds = { startCol: leftW + 2, endCol: W, startRow: 3, endRow: 2 + bodyH };
      hitMap.inspectorMaxScroll = Math.max(0, Math.floor(Number(inspMeta.maxScroll) || 0));
    }
    bodyLines.push(...joinHorizontal(leftBox, rightBox, 1));
  } else {
    const inspH = stackedInspectorHeight(bodyH);
    const masterH = Math.max(6, bodyH - inspH);
    const inspMeta = { maxScroll: 0 };
    bodyLines.push(...buildMasterPanel(renderState, W, masterH, hitMap));
    bodyLines.push(...buildInspectorPanel(renderState, W, inspH, { meta: inspMeta }));
    if (hitMap) {
      hitMap.inspectorBounds = { startCol: 1, endCol: W, startRow: 3 + masterH, endRow: 2 + bodyH };
      hitMap.inspectorMaxScroll = Math.max(0, Math.floor(Number(inspMeta.maxScroll) || 0));
    }
  }
  return bodyLines;
}

/**
 * Pure snapshot renderer: computes exact terminal frame for (cols x rows) and optional 1-based mouse hitMap.
 */
export function renderFrame(state, cols, rows, hitMap = null) {
  if (getIconMode() !== 'ascii') return buildFrame(state, cols, rows, hitMap);
  // ASCII icons promise a 7-bit screen (#510).
  return buildAsciiFrame(() => buildFrame(state, cols, rows, hitMap));
}

function buildFrame(state, cols, rows, hitMap) {
  const hasCols = typeof cols === 'number' && Number.isFinite(cols) && cols > 0;
  const hasRows = typeof rows === 'number' && Number.isFinite(rows) && rows > 0;
  if ((hasCols && cols < 60) || (hasRows && rows < 18)) {
    const physW = Math.max(1, Math.floor(hasCols ? cols : 110));
    const physH = Math.max(1, Math.floor(hasRows ? rows : 30));
    if (hitMap) {
      hitMap.tabs = [];
      hitMap.topChips = [];
      hitMap.selfUpdateBtn = null;
      hitMap.filterPills = [];
      hitMap.filterPillArrows = [];
      hitMap.sortPill = null;
      hitMap.rows = [];
      hitMap.modalItems = [];
      hitMap.helpBtn = null;
      hitMap.prefsBtn = null;
      hitMap.themeBtn = null;
      hitMap.confirmBtns = null;
      hitMap.confirmMaxScroll = 0;
      hitMap.inspectorBounds = null;
      hitMap.inspectorMaxScroll = 0;
      hitMap.textModalMaxScroll = 0;
      hitMap.bugReportMaxScroll = 0;
      hitMap.bugReportEditBtn = null;
      hitMap.diffModalMaxScroll = 0;
      hitMap.diffModalHunkLines = [];
      hitMap.helpMaxScroll = 0;
      hitMap.helpBounds = null;
      hitMap.detailPopupBounds = null;
      hitMap.detailPopupMaxScroll = 0;
      hitMap.psMaxScroll = 0;
      hitMap.psBounds = null;
      hitMap.noticesMaxScroll = 0;
      hitMap.noticesBounds = null;
      hitMap.settingsCategories = [];
      hitMap.settingsBounds = null;
      hitMap.settingsLeftPaneBounds = null;
      hitMap.settingsConfirmBtns = null;
      hitMap.backupBounds = null;
      hitMap.backupMaxScroll = 0;
      hitMap.discoverHideBtn = null;
      hitMap.discoverLimitBtn = null;
      hitMap.skillCategoryPills = [];
      hitMap.skillCategoryArrows = [];
      hitMap.subCategoryPills = [];
      hitMap.subCategoryArrows = [];
      hitMap.ecoGroupBtn = null;
      hitMap.ecoHideBtn = null;
      hitMap.ecoPivotBtn = null;
    }
    return buildSmallTerminalFrame(physW, physH);
  }

  const W = Math.max(60, Math.floor(hasCols ? cols : 110));
  const H = Math.max(18, Math.floor(hasRows ? rows : 30));
  const effectiveUi = getEffectiveUi(state);
  const visibleTabs = getVisibleTabs(state);
  const safeTab = clampTabIndex(state?.tab, state);
  const renderState = safeTab === state?.tab ? state : { ...state, tab: safeTab };
  const isAscii = getIconMode() === 'ascii';

  const installedCli = getInstalledList(renderState);
  const installedAll = getInstalledUnifiedList(renderState);
  const discoverRaw = getDiscoverList(renderState);
  const discoverLimit = renderState?.discoverLimit !== undefined ? renderState.discoverLimit : 10;
  const discover = applyDiscoverCategoryLimit(discoverRaw, discoverLimit);
  const doctor = getDoctorItems(renderState);
  const ecoRows = getEcosystemRows(renderState);
  const countMap = {
    installed: installedAll.length,
    discover: discover.length,
    doctor: doctor.length,
    ecosystem: ecoRows.length,
  };
  const counts = visibleTabs.map((t) => countMap[t.id] ?? 0);

  const outdatedCount = applyTabCategoryFilter('installed', installedAll, 'updates').length;
  const repairCount = installedCli.filter((h) => h.health === 'needs-repair').length;
  const diagErrors = renderState?.doctorDiagnostics?.summary?.errors ?? repairCount;
  const runningWsl = (renderState?.wslInfo?.distros || []).filter((d) => d.state === 'Running').length;

  const lines = [];

  // ── 1. Top Chrome (Wordmark + Version + Self-Update + Clickable Metric Chips) ──
  const spin =
    renderState?.busy || renderState?.loading
      ? ` ${theme.accent(getSpinnerGlyph(renderState, effectiveUi))}`
      : '';
  const appVer = `v${renderState?.appVersion || getAppVersion()}`;
  const selfUpChip = renderState?.selfUpdate?.updateAvailable
    ? ' ' + theme.chip(`${icons.update} v${renderState.selfUpdate.latestVersion}`, theme.accent)
    : '';
  const brandPrefix = ` ${theme.accent(icons.brand)} ${c.bold(theme.text('hm'))} ${theme.muted(appVer)}`;
  // Cached inventory is on screen while the live scan streams in (#260): say so, subtly.
  const refreshingChip =
    W < 100
      ? ''
      : renderState?.inventoryRefreshing
        ? ` ${theme.muted(isAscii ? 'Refreshing...' : 'Refreshing…')}`
        : renderState?.inventoryStale
          ? ` ${theme.warn('Cached (scan failed)')}`
          : '';
  const brand = `${brandPrefix}${selfUpChip}${spin}${refreshingChip}`;

  const hasSecondaryChip = Boolean(
    effectiveUi.showDoctorChip || effectiveUi.showWslChip || effectiveUi.showRamChip
  );
  const showInstalledChip = effectiveUi.viewMode !== 'simple' || hasSecondaryChip;
  const chipSpecs = [];
  if (showInstalledChip) {
    chipSpecs.push({
      id: 'installed',
      str: theme.chip(
        `${installedCli.length} CLI${renderState?.detectDesktopApps ? ` ${isAscii ? '|' : '·'} ${getDesktopList(renderState).length} app` : ''}`,
        theme.subtle
      ),
    });
  }
  chipSpecs.push({
    id: 'updates',
    str:
      outdatedCount > 0
        ? theme.chip(`${outdatedCount} update${outdatedCount > 1 ? 's' : ''}`, theme.warn)
        : theme.chip('up to date', theme.ok),
  });
  if (effectiveUi.showDoctorChip) {
    const canKeyJump = canQuickJumpSimpleDoctor(renderState);
    const keySuffix = canKeyJump ? ` [${visibleTabs.length + 1}]` : '';
    const baseText =
      diagErrors > 0
        ? `${diagErrors} error${diagErrors > 1 ? 's' : ''}`
        : doctor.length > 0
          ? `${doctor.length} doctor`
          : 'clean';
    const chipColor = diagErrors > 0 ? theme.err : doctor.length > 0 ? theme.warn : theme.ok;
    chipSpecs.push({
      id: 'doctor',
      resetFilter: canKeyJump,
      str: theme.chip(`${baseText}${keySuffix}`, chipColor),
    });
  } else if (effectiveUi.viewMode === 'simple' && renderState?.config?.ui?.showDoctorChip !== false) {
    const actionableDoc = getActionableDoctorSummary(renderState, doctor);
    if (shouldShowSimpleDoctorAlert(renderState, actionableDoc)) {
      const hasErrors = actionableDoc.errors > 0;
      const glyph = hasErrors ? icons.error : icons.warn;
      const canKeyJump = canQuickJumpSimpleDoctor(renderState, actionableDoc);
      const keySuffix = canKeyJump ? ` [${visibleTabs.length + 1}]` : '';
      chipSpecs.push({
        id: 'doctor',
        resetFilter: true,
        str: theme.chip(
          `${glyph} ${actionableDoc.actionable} doctor${keySuffix}`,
          hasErrors ? theme.err : theme.warn
        ),
      });
    }
  }
  if (W >= 92) {
    if (IS_WIN && effectiveUi.showWslChip && renderState?.wslInfo?.available) {
      const wslRam = renderState?.processInfo?.wslVm?.running
        ? ` ${formatBytes(renderState.processInfo.wslVm.ramBytes)}`
        : '';
      chipSpecs.push({
        id: 'wsl',
        str:
          runningWsl > 0
            ? theme.chip(`WSL ${runningWsl} on${wslRam}`, theme.ok)
            : theme.chip('WSL idle', theme.muted),
      });
    } else if (!IS_WIN && effectiveUi.viewMode === 'full') {
      chipSpecs.push({ id: 'platform', str: theme.chip(getPlatformLabel(), theme.accent2) });
    }
  }
  if (W >= 106 && effectiveUi.showRamChip && renderState?.processInfo?.totalAiRamBytes > 0) {
    const totalHostGb = Math.max(1, Math.round(os.totalmem() / (1024 ** 3)));
    const aiRamCompact = formatBytes(renderState.processInfo.totalAiRamBytes).replace(' GB', 'G').replace(' MB', 'M');
    chipSpecs.push({ id: 'ram', str: theme.chip(`AI ${aiRamCompact}/${totalHostGb}G`, theme.info) });
  }
  if (renderState?.remoteControl?.enabled) {
    const rc = renderState.remoteControl;
    const rcLabel = rc.isLan
      ? rc.readonly
        ? 'REMOTE LAN RO'
        : 'REMOTE LAN'
      : rc.readonly
        ? 'REMOTE RO'
        : 'REMOTE';
    const rcColor = rc.isLan ? theme.warn : theme.accent2;
    chipSpecs.push({ id: 'remote', str: theme.chip(rcLabel, rcColor) });
  }
  // Too narrow: drop whole chips, least important first, so `truncateVisible` never clips REMOTE (#511).
  const joinChips = () => chipSpecs.map((ch) => ch.str).join(' ') + ' ';
  let rightChips = joinChips();
  for (const id of ['ram', 'platform', 'wsl', 'installed', 'doctor', 'updates']) {
    if (visibleLength(brand) + 1 + visibleLength(rightChips) <= W) break;
    const at = chipSpecs.findIndex((ch) => ch.id === id);
    if (at < 0) continue;
    chipSpecs.splice(at, 1);
    rightChips = joinChips();
  }
  const gap1 = Math.max(1, W - visibleLength(brand) - visibleLength(rightChips));
  lines.push(truncateVisible(brand + ' '.repeat(gap1) + rightChips, W));

  if (hitMap) {
    hitMap.selfUpdateBtn = selfUpChip
      ? {
          row: 1,
          startCol: visibleLength(brandPrefix) + 2,
          endCol: visibleLength(brandPrefix) + visibleLength(selfUpChip),
        }
      : null;
    hitMap.topChips = [];
    let chipCol = visibleLength(brand) + gap1 + 1;
    for (const ch of chipSpecs) {
      const cw = visibleLength(ch.str);
      if (chipCol <= W) {
        const hitEntry = { id: ch.id, row: 1, startCol: chipCol, endCol: Math.min(W, chipCol + cw - 1) };
        if (ch.resetFilter) hitEntry.resetFilter = true;
        hitMap.topChips.push(hitEntry);
      }
      chipCol += cw + 1;
    }
  }

  // ── 2. Tab Strip ──
  const showTabIcons = W >= 96 && getIconMode() === 'nerd';
  const themeShort = (getTheme()?.name || 'theme').split(' ')[0];
  const themeHint = effectiveUi.showThemeHint && W >= 104 ? `${theme.keyCap('t')} ${theme.muted(themeShort)}  ` : '';
  const prefsHint = W >= 78 ? `${theme.keyCap('P')} ${theme.muted('prefs')}  ` : '';
  const helpHint = `${theme.keyCap('?')} ${theme.muted('help')} `;
  const rightHints = themeHint + prefsHint + helpHint;
  const maxLeftW = W - visibleLength(rightHints) - 1;
  const tabStrip = buildTabStrip(visibleTabs, counts, safeTab, maxLeftW, { showIcons: showTabIcons, isAscii });
  const leftTabs = tabStrip.text;
  const gap2 = Math.max(1, W - visibleLength(leftTabs) - visibleLength(rightHints));
  lines.push(leftTabs + ' '.repeat(gap2) + rightHints);

  if (hitMap) {
    hitMap.tabs = tabStrip.hits.map((h) => ({
      tabIdx: h.tabIdx,
      tabId: visibleTabs[h.tabIdx].id,
      row: 2,
      startCol: h.startCol,
      endCol: h.endCol,
    }));
    const helpW = visibleLength(helpHint);
    const prefsW = visibleLength(prefsHint);
    const themeW = visibleLength(themeHint);
    hitMap.helpBtn = { row: 2, startCol: Math.max(1, W - helpW + 1), endCol: W };
    hitMap.prefsBtn =
      prefsW > 0
        ? { row: 2, startCol: Math.max(1, W - helpW - prefsW + 1), endCol: Math.max(1, W - helpW) }
        : null;
    hitMap.themeBtn =
      themeW > 0
        ? {
            row: 2,
            startCol: Math.max(1, W - helpW - prefsW - themeW + 1),
            endCol: Math.max(1, W - helpW - prefsW),
          }
        : null;
    hitMap.rows = [];
    hitMap.modalItems = [];
    hitMap.confirmBtns = null;
    hitMap.confirmMaxScroll = 0;
    hitMap.inspectorBounds = null;
    hitMap.inspectorMaxScroll = 0;
    hitMap.textModalMaxScroll = 0;
    hitMap.bugReportMaxScroll = 0;
    hitMap.bugReportEditBtn = null;
    hitMap.diffModalMaxScroll = 0;
    hitMap.diffModalHunkLines = [];
    hitMap.helpMaxScroll = 0;
    hitMap.helpBounds = null;
    hitMap.detailPopupBounds = null;
    hitMap.detailPopupMaxScroll = 0;
    hitMap.welcomeMaxScroll = 0;
    hitMap.welcomeSize = null;
    hitMap.psMaxScroll = 0;
    hitMap.psBounds = null;
    hitMap.noticesMaxScroll = 0;
    hitMap.noticesBounds = null;
    hitMap.settingsCategories = [];
    hitMap.settingsBounds = null;
    hitMap.settingsLeftPaneBounds = null;
    hitMap.settingsConfirmBtns = null;
    hitMap.backupBounds = null;
    hitMap.backupMaxScroll = 0;
    hitMap.filterPills = [];
    hitMap.filterPillArrows = [];
    hitMap.skillCategoryPills = [];
    hitMap.skillCategoryArrows = [];
    hitMap.subCategoryPills = [];
    hitMap.subCategoryArrows = [];
    hitMap.sortPill = null;
    hitMap.discoverHideBtn = null;
    hitMap.discoverLimitBtn = null;
    hitMap.ecoGroupBtn = null;
    hitMap.ecoHideBtn = null;
    hitMap.ecoPivotBtn = null;
  }

  const bodyH = Math.max(10, H - 3); // 2 header lines + 1 footer line

  // ── 3. Overlay Modals (Canonical Z-Order via getTopActiveModal) ──
  // Redact home paths while backdrop rows are whole: a modal can leave only part of one visible (#588).
  const getBgLines = () =>
    buildMainBodyLines(renderState, safeTab, W, bodyH, effectiveUi, isAscii, null).map(redactBackdropRow);
  const topModal = getTopActiveModal(renderState);

  if (topModal === 'help') {
    const bgLines = getBgLines();
    const helpMeta = { maxScroll: 0 };
    const placement = renderCenteredOverlay(W, bodyH, buildHelpOverlay(W, renderState, bodyH, helpMeta), true, bgLines);
    lines.push(...placement.lines);
    if (hitMap) {
      hitMap.helpMaxScroll = Math.max(0, Math.floor(Number(helpMeta.maxScroll) || 0));
      hitMap.helpBounds = {
        startCol: placement.leftPad + 1,
        endCol: placement.leftPad + placement.modalW,
        startRow: 3 + placement.topPad,
        endRow: 3 + placement.topPad + placement.modalH - 1,
      };
    }
  } else if (topModal === 'about') {
    const bgLines = getBgLines();
    const aboutMeta = { maxScroll: 0 };
    const modalLines = buildAboutModal(renderState.aboutModal, renderState.selfUpdate, W, bodyH, aboutMeta);
    const placement = renderCenteredOverlay(W, bodyH, modalLines, true, bgLines);
    lines.push(...placement.lines);
    if (hitMap) {
      hitMap.aboutMaxScroll = aboutMeta.maxScroll;
      hitMap.aboutBounds = {
        startCol: placement.leftPad + 1,
        endCol: placement.leftPad + placement.modalW,
        startRow: 3 + placement.topPad,
        endRow: 3 + placement.topPad + placement.modalH - 1,
      };
    }
  } else if (topModal === 'skillDrift') {
    const bgLines = getBgLines();
    const driftMeta = { maxScroll: 0 };
    const built = buildSkillDriftModal(renderState.skillDriftModal, W, bodyH, driftMeta);
    const placement = renderCenteredOverlay(W, bodyH, built.lines, true, bgLines);
    lines.push(...placement.lines);
    if (hitMap) {
      hitMap.skillDriftMaxScroll = driftMeta.maxScroll;
      const firstRow = 3 + placement.topPad + built.firstOptionOffset;
      SKILL_DRIFT_OPTIONS.forEach((_, idx) => {
        hitMap.modalItems.push({
          idx,
          rowStart: firstRow + idx,
          rowEnd: firstRow + idx,
          startCol: placement.leftPad + 2,
          endCol: placement.leftPad + placement.modalW - 1,
        });
      });
    }
  } else if (topModal === 'pathShadow') {
    const bgLines = getBgLines();
    const shadowMeta = { maxScroll: 0 };
    const built = buildPathShadowModal(renderState.pathShadowModal, W, bodyH, shadowMeta);
    const placement = renderCenteredOverlay(W, bodyH, built.lines, true, bgLines);
    lines.push(...placement.lines);
    if (hitMap) {
      hitMap.pathShadowMaxScroll = shadowMeta.maxScroll;
      const firstRow = 3 + placement.topPad + built.firstOptionOffset;
      PATH_SHADOW_OPTIONS.forEach((_, idx) => {
        hitMap.modalItems.push({
          idx,
          rowStart: firstRow + idx,
          rowEnd: firstRow + idx,
          startCol: placement.leftPad + 2,
          endCol: placement.leftPad + placement.modalW - 1,
        });
      });
    }
  } else if (topModal === 'theme') {
    const bgLines = getBgLines();
    const built = buildThemeModal(renderState.themeModal, W, bodyH);
    const placement = renderCenteredOverlay(W, bodyH, built.lines, true, bgLines);
    lines.push(...placement.lines);
    if (hitMap) {
      const firstRow = 3 + placement.topPad + 3; // top border + header + rule
      for (let i = 0; i < built.visibleCount; i++) {
        hitMap.modalItems.push({
          idx: built.scrollStart + i,
          rowStart: firstRow + i,
          rowEnd: firstRow + i,
          startCol: placement.leftPad + 2,
          endCol: placement.leftPad + placement.modalW - 1,
        });
      }
    }
  } else if (topModal === 'settings') {
    const bgLines = getBgLines();
    const sm = renderState.settingsModal;
    sm.maskSensitiveInput = Boolean(renderState.remoteControl?.enabled);
    const built = buildSettingsModal(sm, W, bodyH, getTheme()?.name);
    const placement = renderCenteredOverlay(W, bodyH, built.lines, true, bgLines);
    lines.push(...placement.lines);
    if (hitMap) {
      hitMap.settingsBounds = {
        startCol: placement.leftPad + 1,
        endCol: placement.leftPad + placement.modalW,
        startRow: 3 + placement.topPad,
        endRow: 3 + placement.topPad + placement.modalH - 1,
      };
      const isMainMode = !sm.mode || sm.mode === 'main';
      const isTwoPane = isMainMode && built.firstItemOffset === 3;
      const innerModalW = Math.max(4, placement.modalW - 2);
      const catW = isTwoPane ? settingsCategoryWidth(innerModalW) : 0;
      const firstRow = 3 + placement.topPad + built.firstItemOffset;
      if (isTwoPane) {
        hitMap.settingsLeftPaneBounds = {
          startCol: placement.leftPad + 2,
          endCol: placement.leftPad + 1 + catW,
          startRow: 3 + placement.topPad + 2,
          endRow: 3 + placement.topPad + placement.modalH - 2,
        };
        for (let i = 0; i < SETTINGS_CATEGORIES.length; i++) {
          hitMap.settingsCategories.push({
            idx: i,
            rowStart: firstRow + i,
            rowEnd: firstRow + i,
            startCol: placement.leftPad + 2,
            endCol: placement.leftPad + 1 + catW,
          });
        }
      } else if (isMainMode && Array.isArray(built.narrowCategoryPills) && built.narrowCategoryPills.length > 0) {
        const boxLeft = placement.leftPad + 1;
        for (const pill of built.narrowCategoryPills) {
          const pillRow = 3 + placement.topPad + pill.rowOffset;
          hitMap.settingsCategories.push({
            idx: pill.idx,
            rowStart: pillRow,
            rowEnd: pillRow,
            startCol: boxLeft + pill.start,
            endCol: Math.min(placement.leftPad + placement.modalW - 1, boxLeft + pill.end),
          });
        }
      }
      if ((sm.mode === 'confirm-reset' || sm.mode === 'confirm-clear-data') && built.confirmBtns) {
        const btnRow = 3 + placement.topPad + built.confirmBtns.rowOffset;
        if (btnRow >= 3 + placement.topPad && btnRow < 3 + placement.topPad + placement.modalH) {
          const boxLeft = placement.leftPad + 1;
          hitMap.settingsConfirmBtns = {
            row: btnRow,
            yesStart: boxLeft + built.confirmBtns.yesStart,
            yesEnd: boxLeft + built.confirmBtns.yesEnd,
            noStart: boxLeft + built.confirmBtns.noStart,
            noEnd: boxLeft + built.confirmBtns.noEnd,
          };
        }
      }
      if (built.visibleCount > 0 && built.firstItemOffset > 0) {
        const itemStartCol = isTwoPane ? placement.leftPad + 3 + catW : placement.leftPad + 2;
        for (let i = 0; i < built.visibleCount; i++) {
          hitMap.modalItems.push({
            idx: built.scrollStart + i,
            rowStart: firstRow + i,
            rowEnd: firstRow + i,
            startCol: itemStartCol,
            endCol: placement.leftPad + placement.modalW - 1,
          });
        }
      }
    }
  } else if (topModal === 'welcome') {
    const bgLines = getBgLines();
    const welcomeMeta = { maxScroll: 0 };
    const builtLines = buildWelcomeModal(renderState.welcomeModal, W, bodyH, welcomeMeta);
    lines.push(...renderCenteredOverlay(W, bodyH, builtLines, false, bgLines));
    if (hitMap) {
      hitMap.welcomeMaxScroll = Math.max(0, Math.floor(Number(welcomeMeta.maxScroll) || 0));
      hitMap.welcomeSize = { width: W, height: bodyH };
    }
  } else if (topModal === 'palette') {
    const bgLines = getBgLines();
    const paletteItems = buildCommandPaletteItems(renderState);
    const built = buildCommandPaletteModal(renderState.paletteModal, paletteItems, W, bodyH);
    const placement = renderCenteredOverlay(W, bodyH, built.lines, true, bgLines);
    lines.push(...placement.lines);
    if (hitMap && built.visibleCount > 0) {
      const firstRow = 3 + placement.topPad + built.listStartOffset;
      for (let i = 0; i < built.visibleCount; i++) {
        hitMap.modalItems.push({
          idx: built.scrollStart + i,
          rowStart: firstRow + i,
          rowEnd: firstRow + i,
          startCol: placement.leftPad + 2,
          endCol: placement.leftPad + placement.modalW - 1,
        });
      }
    }
  } else if (topModal === 'processes') {
    const bgLines = getBgLines();
    const psMeta = { maxScroll: 0, visibleRows: 0 };
    const modalLines = buildProcessesModal(renderState, W, bodyH, psMeta);
    const placement = renderCenteredOverlay(W, bodyH, modalLines, true, bgLines);
    lines.push(...placement.lines);
    if (hitMap) {
      hitMap.psMaxScroll = Math.max(0, Math.floor(Number(psMeta.maxScroll) || 0));
      hitMap.psBounds = {
        startCol: placement.leftPad + 1,
        endCol: placement.leftPad + placement.modalW,
        startRow: 3 + placement.topPad,
        endRow: 3 + placement.topPad + placement.modalH - 1,
      };
    }
  } else if (topModal === 'notices') {
    const bgLines = getBgLines();
    const noticesMeta = { maxScroll: 0 };
    const modalLines = buildNoticesModal(renderState.noticesModal, renderState.noticeHistory, W, bodyH, noticesMeta);
    const placement = renderCenteredOverlay(W, bodyH, modalLines, true, bgLines);
    lines.push(...placement.lines);
    if (hitMap) {
      hitMap.noticesMaxScroll = Math.max(0, Math.floor(Number(noticesMeta.maxScroll) || 0));
      hitMap.noticesBounds = {
        startCol: placement.leftPad + 1,
        endCol: placement.leftPad + placement.modalW,
        startRow: 3 + placement.topPad,
        endRow: 3 + placement.topPad + placement.modalH - 1,
      };
    }
  } else if (topModal === 'actionMenu') {
    const bgLines = getBgLines();
    const menuMeta = { visibleStart: 0, visibleCount: 0, rowTop: 2, items: /** @type {Array<{ idx: number, rowOffset: number }>} */ ([]), headerOffsets: /** @type {number[]} */ ([]) };
    const modalLines = buildActionMenuModal(renderState.actionMenu, W, bodyH, menuMeta);
    const placement = renderCenteredOverlay(W, bodyH, modalLines, true, bgLines);
    lines.push(...placement.lines);
    if (hitMap) {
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
  } else if (topModal === 'diff') {
    const dmMeta = { maxScroll: 0, hunkLineIndices: [] };
    const dmLiveDoctor = canDiffModalOpenDoctor(renderState, renderState.diffModal);
    const dmView =
      dmLiveDoctor === Boolean(renderState.diffModal.showDoctorAction)
        ? renderState.diffModal
        : { ...renderState.diffModal, showDoctorAction: dmLiveDoctor };
    if (W >= 72 && bodyH >= 14) {
      const bgLines = getBgLines();
      const dmW = Math.min(W - 2, 140);
      const dmH = Math.min(bodyH - 2, 34);
      lines.push(...renderCenteredOverlay(W, bodyH, renderDiffModal(dmView, dmW, dmH, { meta: dmMeta }), false, bgLines));
    } else {
      lines.push(...renderDiffModal(dmView, W, bodyH, { meta: dmMeta }));
    }
    if (hitMap) {
      hitMap.diffModalMaxScroll = Math.max(0, Math.floor(Number(dmMeta.maxScroll) || 0));
      hitMap.diffModalHunkLines = Array.isArray(dmMeta.hunkLineIndices) ? dmMeta.hunkLineIndices : [];
    }
  } else if (topModal === 'bugReport') {
    const bgLines = getBgLines();
    const bmMeta = { maxScroll: 0, editBtnRange: null };
    const bmLines =
      renderState.bugReportModal.view === 'errors'
        ? renderErrorInboxView(renderState.bugReportModal.errorInbox, W, bodyH, { meta: bmMeta })
        : renderBugReportModal(renderState.bugReportModal, W, bodyH, { meta: bmMeta });
    const placement = renderCenteredOverlay(W, bodyH, bmLines, true, bgLines);
    lines.push(...placement.lines);
    if (hitMap) {
      hitMap.bugReportMaxScroll = Math.max(0, Math.floor(Number(bmMeta.maxScroll) || 0));
      const boxLeft = placement.leftPad + 1;
      hitMap.bugReportEditBtn = bmMeta.editBtnRange
        ? {
            row: 3 + placement.topPad + bmMeta.editBtnRange.rowOffset,
            startCol: boxLeft + bmMeta.editBtnRange.start,
            endCol: boxLeft + bmMeta.editBtnRange.end,
          }
        : null;
    }
  } else if (topModal === 'text') {
    const tmMeta = { maxScroll: 0 };
    const tmShowDoctor = canTextModalOpenDoctor(renderState, renderState.textModal);
    if (W >= 72 && bodyH >= 14) {
      const bgLines = getBgLines();
      const tmW = Math.min(W - 4, 96);
      const tmH = Math.min(bodyH - 2, 26);
      lines.push(
        ...renderCenteredOverlay(
          W,
          bodyH,
          renderTextModal(renderState.textModal, tmW, tmH, { meta: tmMeta, showDoctorAction: tmShowDoctor }),
          false,
          bgLines
        )
      );
    } else {
      lines.push(...renderTextModal(renderState.textModal, W, bodyH, { meta: tmMeta, showDoctorAction: tmShowDoctor }));
    }
    if (hitMap) {
      hitMap.textModalMaxScroll = Math.max(0, Math.floor(Number(tmMeta.maxScroll) || 0));
    }
  } else if (topModal === 'picker') {
    const bgLines = getBgLines();
    const pickerMeta = { visibleStart: 0, visibleCount: 0, rowTop: 4 };
    const modalLines = buildDedupePickerModal(renderState.picker, W, bodyH, pickerMeta);
    const placement = renderCenteredOverlay(W, bodyH, modalLines, true, bgLines);
    lines.push(...placement.lines);
    if (hitMap) {
      const firstCopyRow = 3 + placement.topPad + pickerMeta.rowTop;
      for (let i = 0; i < pickerMeta.visibleCount; i++) {
        hitMap.modalItems.push({
          idx: pickerMeta.visibleStart + i,
          rowStart: firstCopyRow + i * 2,
          rowEnd: firstCopyRow + i * 2 + 1,
          startCol: placement.leftPad + 2,
          endCol: placement.leftPad + placement.modalW - 1,
        });
      }
    }
  } else if (topModal === 'confirm') {
    const bgLines = getBgLines();
    const confirmMeta = { maxScroll: 0, btnRowOffset: 0, confirmBtnRange: null, cancelBtnRange: null };
    const modalLines = buildConfirmModal(renderState.confirm, W, bodyH, confirmMeta);
    const placement = renderCenteredOverlay(W, bodyH, modalLines, true, bgLines);
    lines.push(...placement.lines);
    if (hitMap) {
      hitMap.confirmMaxScroll = Math.max(0, Math.floor(Number(confirmMeta.maxScroll) || 0));
      const btnRow = 3 + placement.topPad + confirmMeta.btnRowOffset;
      if (
        confirmMeta.confirmBtnRange &&
        confirmMeta.cancelBtnRange &&
        btnRow >= 3 + placement.topPad &&
        btnRow < 3 + placement.topPad + placement.modalH
      ) {
        const boxLeft = placement.leftPad + 1;
        hitMap.confirmBtns = {
          row: btnRow,
          yesStart: boxLeft + confirmMeta.confirmBtnRange.start,
          yesEnd: boxLeft + confirmMeta.confirmBtnRange.end,
          noStart: boxLeft + confirmMeta.cancelBtnRange.start,
          noEnd: boxLeft + confirmMeta.cancelBtnRange.end,
        };
      }
    }
  } else if (topModal === 'backup') {
    const bgLines = getBgLines();
    const bmMeta = { visibleStart: 0, visibleCount: 0, listStartOffset: 3, maxScroll: 0, view: 'snapshots' };
    const built = renderBackupModal(renderState.backupModal, W, bodyH, bmMeta);
    const placement = renderCenteredOverlay(W, bodyH, built.lines, true, bgLines);
    lines.push(...placement.lines);
    if (hitMap) {
      hitMap.backupMaxScroll = Math.max(0, Math.floor(Number(bmMeta.maxScroll) || 0));
      hitMap.backupBounds = {
        startCol: placement.leftPad + 1,
        endCol: placement.leftPad + placement.modalW,
        startRow: 3 + placement.topPad,
        endRow: 3 + placement.topPad + placement.modalH - 1,
      };
      if (bmMeta.view !== 'diff' && built.visibleCount > 0) {
        const firstRow = 3 + placement.topPad + built.listStartOffset;
        for (let i = 0; i < built.visibleCount; i++) {
          hitMap.modalItems.push({
            idx: built.visibleStart + i,
            rowStart: firstRow + i,
            rowEnd: firstRow + i,
            startCol: placement.leftPad + 2,
            endCol: placement.leftPad + placement.modalW - 1,
          });
        }
      }
    }
  } else if (topModal === 'modal') {
    const modalSpinGlyph = effectiveUi.reducedMotion
      ? isAscii
        ? '.'
        : '…'
      : getSpinnerFrame(renderState.spinIdx);
    const logLines = renderLogModal(renderState.modal, W, bodyH, renderState.spinIdx || 0, {
      spinGlyph: modalSpinGlyph,
    });
    lines.push(...logLines);
  } else if (topModal === 'detailPopup') {
    const bgLines = getBgLines();
    const activeTabId = getTabId(safeTab, renderState);
    const activeSlot = getCanonicalTabIndex(activeTabId);
    const modalW = Math.min(W, Math.max(Math.min(54, W), Math.min(82, W - 8)));
    const modalH = Math.min(bodyH, Math.max(Math.min(12, bodyH), Math.min(24, bodyH - 2)));
    const popupState = { ...renderState, inspectorScroll: renderState.detailPopup.scroll || 0 };
    const popupMeta = { inspectorMaxScroll: 0, maxScroll: 0 };
    let popupLines;
    let popupMaxScroll = 0;
    if (activeTabId === 'doctor') {
      const docItems = getDoctorDisplayItems(renderState);
      const docSelIdx = Math.max(0, Math.min(renderState.selected?.[activeSlot] || 0, Math.max(0, docItems.length - 1)));
      popupLines = buildDoctorInspectorPanel(popupState, docItems[docSelIdx] || null, modalW, modalH, popupMeta, {
        isPopup: true,
      });
      popupMaxScroll = popupMeta.inspectorMaxScroll || 0;
    } else if (activeTabId === 'ecosystem') {
      const ecoItems = getEcosystemItems(renderState);
      const ecoSelIdx = Math.max(0, Math.min(renderState.selected?.[activeSlot] || 0, Math.max(0, ecoItems.length - 1)));
      popupLines = buildEcosystemInspectorPanel(popupState, ecoItems[ecoSelIdx] || null, modalW, modalH, popupMeta, {
        isPopup: true,
      });
      popupMaxScroll = popupMeta.inspectorMaxScroll || 0;
    } else {
      popupLines = buildInspectorPanel(popupState, modalW, modalH, { isPopup: true, meta: popupMeta });
      popupMaxScroll = popupMeta.maxScroll || 0;
    }
    const placement = renderCenteredOverlay(W, bodyH, popupLines, true, bgLines);
    lines.push(...placement.lines);
    if (hitMap) {
      hitMap.detailPopupBounds = {
        startCol: placement.leftPad + 1,
        endCol: placement.leftPad + placement.modalW,
        startRow: 3 + placement.topPad,
        endRow: 3 + placement.topPad + placement.modalH - 1,
      };
      hitMap.detailPopupMaxScroll = Math.max(0, Math.floor(Number(popupMaxScroll) || 0));
    }
  } else {
    // ── 4. Responsive Main Layout ──
    let bodyLines = buildMainBodyLines(renderState, safeTab, W, bodyH, effectiveUi, isAscii, hitMap);
    if (renderState.toast?.text) {
      bodyLines = compositeToastPill(bodyLines, renderState.toast, W, bodyH);
    }
    lines.push(...bodyLines);
  }

  // ── 5. Keycap Footer Bar (active modals own their internal footer; preserve notices only) ──
  if (topModal) {
    // About reports copy/update results as info toasts, so it shows them on the notice line too.
    const notice = renderState?.notice || (topModal === 'about' ? renderState?.toast : null);
    // Pad the idle footer: a trailing empty string reads as a missing row in screen captures.
    lines.push(notice ? renderFooterNotice(notice, W, { dismissible: topModal !== 'about', reportable: false }) : ' '.repeat(W));
  } else {
    lines.push(buildFooter(renderState, W));
  }

  return lines.slice(0, H).join('\n');
}
