import { DEFAULT_CONFIG, getConfigPath } from '../config.js';
import { DEFAULT_REGISTRY_URL } from '../registry.js';
import {
  c,
  theme,
  BOX,
  icons,
  padRight,
  truncateVisible,
  visibleLength,
  paintSelectedRow,
  wrapText,
  renderBox,
  sanitizeText,
  getTheme,
} from '../ansi.js';
import { isEnterKey, isUpKey, isDownKey, isLeftKey, isRightKey } from './input.js';

export const ICON_MODES = ['auto', 'nerd', 'unicode'];
export const DISCOVER_LIMIT_OPTIONS = [5, 10, 15, 20, 30, 0];
const MAX_URL_INPUT_LEN = 512;

function cloneConfigSnapshot(config = {}) {
  const src = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
  return {
    ...DEFAULT_CONFIG,
    ...src,
    pinnedVersions:
      src.pinnedVersions && typeof src.pinnedVersions === 'object' && !Array.isArray(src.pinnedVersions)
        ? { ...src.pinnedVersions }
        : {},
    ignoredHarnesses: Array.isArray(src.ignoredHarnesses) ? [...src.ignoredHarnesses] : [],
    updateOverrides:
      src.updateOverrides && typeof src.updateOverrides === 'object' && !Array.isArray(src.updateOverrides)
        ? { ...src.updateOverrides }
        : {},
    customHarnesses: Array.isArray(src.customHarnesses) ? [...src.customHarnesses] : [],
  };
}

function formatDiscoverLimit(val) {
  const n = typeof val === 'number' && Number.isFinite(val) ? val : DEFAULT_CONFIG.discoverLimitPerCategory;
  return n === 0 ? 'All (0)' : String(n);
}

function formatIconMode(val) {
  if (val === 'nerd') return 'nerd';
  if (val === 'unicode') return 'unicode';
  return 'auto';
}

/**
 * Redact embedded credentials (userinfo, ?query, #hash) from a registry URL for display/notices.
 * Returns `https://origin/path` (or `<redacted-url>` if malformed).
 */
export function redactRegistryUrl(url) {
  if (typeof url !== 'string' || !url.trim()) return '';
  try {
    const u = new URL(url.trim());
    if (u.origin && u.origin !== 'null') {
      return sanitizeText(`${u.origin}${u.pathname}`);
    }
    return sanitizeText(`${u.protocol}//<redacted>`);
  } catch {
    return '<redacted-url>';
  }
}

function hasRedactedUrlParts(url) {
  if (typeof url !== 'string' || !url.trim()) return false;
  try {
    const u = new URL(url.trim());
    return Boolean(u.username || u.password || u.search || u.hash);
  } catch {
    return true;
  }
}

function formatRegistryUrlSummary(url) {
  if (typeof url !== 'string' || !url.trim()) return 'Default (GitHub)';
  return redactRegistryUrl(url);
}

/**
 * Validate a custom registry URL.
 * Empty input resets to null (built-in default). Non-empty input MUST be a strict https:// URL.
 *
 * @param {string} raw
 * @returns {{ ok: true, value: string | null } | { ok: false, error: string }}
 */
export function validateRegistryUrl(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) {
    return { ok: true, value: null };
  }
  if (/[\s\x00-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, error: 'URL must not contain whitespace or control characters.' };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Invalid URL format. Expected https://host/path/registry.json' };
  }
  if (parsed.protocol !== 'https:') {
    return {
      ok: false,
      error: `Only https:// URLs are allowed (${parsed.protocol} is rejected).`,
    };
  }
  if (!parsed.hostname) {
    return { ok: false, error: 'URL must include a valid hostname.' };
  }
  return { ok: true, value: parsed.toString() };
}

/**
 * Create initial state for the unified [,] Settings modal.
 */
export function createSettingsModalState(config, harnesses = []) {
  return {
    mode: 'main',
    selected: 0,
    scrollStart: 0,
    subSelected: 0,
    subScrollStart: 0,
    confirmSelected: 1, // Safe default: Cancel (0 = Reset, 1 = Cancel)
    inputBuffer: '',
    inputError: null,
    configSnapshot: cloneConfigSnapshot(config),
    harnesses: Array.isArray(harnesses) ? harnesses : [],
  };
}

/**
 * Build the ordered list of all 11 settings rows (plus Reset All) for main mode.
 */
export function getSettingsRows(sm, currentThemeName) {
  const cfg = sm?.configSnapshot || DEFAULT_CONFIG;
  const themeLabel = sanitizeText(currentThemeName || getTheme()?.name || cfg.theme || DEFAULT_CONFIG.theme);
  const pinnedEntries = Object.entries(cfg.pinnedVersions || {});
  const ignoredList = Array.isArray(cfg.ignoredHarnesses) ? cfg.ignoredHarnesses : [];
  const customList = Array.isArray(cfg.customHarnesses) ? cfg.customHarnesses : [];
  const overrideEntries = Object.entries(cfg.updateOverrides || {});

  return [
    {
      key: 'detectDesktopApps',
      section: 'General',
      kind: 'boolean',
      label: 'Detect Desktop Apps',
      value: Boolean(cfg.detectDesktopApps),
      displayValue: cfg.detectDesktopApps ? 'ON' : 'OFF',
      hint: 'Scan companion desktop AI apps alongside CLI harnesses (Enter/Space to toggle).',
    },
    {
      key: 'mouse',
      section: 'General',
      kind: 'boolean',
      label: 'Mouse Support',
      value: Boolean(cfg.mouse),
      displayValue: cfg.mouse ? 'ON' : 'OFF',
      hint: 'Enable mouse clicks and wheel scrolling in the TUI (disable for native text selection).',
    },
    {
      key: 'keepLatestOldBackup',
      section: 'General',
      kind: 'boolean',
      label: 'Keep Latest .old Backup',
      value: Boolean(cfg.keepLatestOldBackup),
      displayValue: cfg.keepLatestOldBackup ? 'ON' : 'OFF',
      hint: 'Retain 1 newest .old binary per harness during Doctor cleanup for quick rollback.',
    },
    {
      key: 'icons',
      section: 'Appearance',
      kind: 'enum',
      options: ICON_MODES,
      label: 'Icon Set',
      value: formatIconMode(cfg.icons),
      displayValue: formatIconMode(cfg.icons),
      hint: 'Icon glyphs: auto (detect Nerd Font), nerd (force Nerd Font), or unicode (←/→ or Enter).',
    },
    {
      key: 'discoverLimitPerCategory',
      section: 'Appearance',
      kind: 'enum',
      options: DISCOVER_LIMIT_OPTIONS,
      label: 'Discover Limit / Category',
      value: typeof cfg.discoverLimitPerCategory === 'number' ? cfg.discoverLimitPerCategory : DEFAULT_CONFIG.discoverLimitPerCategory,
      displayValue: formatDiscoverLimit(cfg.discoverLimitPerCategory),
      hint: 'Max entries shown per category in Discover: 5, 10, 15, 20, 30, or All (0).',
    },
    {
      key: 'theme',
      section: 'Appearance',
      kind: 'theme',
      label: 'Color Theme',
      value: cfg.theme || DEFAULT_CONFIG.theme,
      displayValue: themeLabel,
      hint: 'Open the live-preview [t] Theme Selector to preview and save a color theme.',
    },
    {
      key: 'registryUrl',
      section: 'Catalog',
      kind: 'url',
      label: 'Custom Registry URL',
      value: cfg.registryUrl || null,
      displayValue: formatRegistryUrlSummary(cfg.registryUrl),
      hint: 'Enter to edit custom https:// registry.json URL · Backspace/r to reset to default.',
    },
    {
      key: 'pinnedVersions',
      section: 'Per-Harness',
      kind: 'pin-picker',
      label: 'Pinned Versions',
      value: cfg.pinnedVersions || {},
      displayValue:
        pinnedEntries.length > 0
          ? `${pinnedEntries.length} pinned`
          : 'None',
      hint: 'Enter to pin installed harness versions (skips updates) or unpin existing pins.',
    },
    {
      key: 'ignoredHarnesses',
      section: 'Per-Harness',
      kind: 'ignore-picker',
      label: 'Ignored Harnesses',
      value: ignoredList,
      displayValue:
        ignoredList.length > 0
          ? `${ignoredList.length} hidden`
          : 'None',
      hint: 'Enter to hide or unhide specific harnesses from updates and bulk checks.',
    },
    {
      key: 'customHarnesses',
      section: 'Advanced',
      kind: 'config-file',
      label: 'Custom Harnesses',
      value: customList,
      displayValue: `${customList.length} ${customList.length === 1 ? 'entry' : 'entries'}`,
      hint: 'Press Enter or [o] to edit customHarnesses definitions directly in config.json.',
    },
    {
      key: 'updateOverrides',
      section: 'Advanced',
      kind: 'config-file',
      label: 'Update Overrides',
      value: cfg.updateOverrides || {},
      displayValue: `${overrideEntries.length} ${overrideEntries.length === 1 ? 'override' : 'overrides'}`,
      hint: 'Press Enter or [o] to edit custom per-harness updateOverrides commands in config.json.',
    },
    {
      key: 'resetAll',
      section: 'Danger',
      kind: 'reset',
      label: 'Reset All Settings',
      value: null,
      displayValue: 'Restore defaults',
      hint: 'Press Enter or [R] to confirm resetting all 11 settings back to factory defaults.',
    },
  ];
}

function getPinPickerItems(sm) {
  const pinnedMap = sm?.configSnapshot?.pinnedVersions || {};
  const byId = new Map();

  for (const h of sm?.harnesses || []) {
    if (!h || !h.id) continue;
    const isPinned = Boolean(pinnedMap[h.id]);
    const isInstalled = h.installed !== undefined ? Boolean(h.installed) : Boolean(h.installedVersion);
    if (!isInstalled && !isPinned) continue;
    byId.set(h.id, {
      id: h.id,
      name: sanitizeText(h.name || h.id),
      installed: isInstalled,
      installedVersion: h.installedVersion ? sanitizeText(h.installedVersion) : null,
      pinnedVersion: pinnedMap[h.id] ? sanitizeText(pinnedMap[h.id]) : null,
    });
  }

  for (const [id, ver] of Object.entries(pinnedMap)) {
    if (!byId.has(id)) {
      byId.set(id, {
        id,
        name: sanitizeText(id),
        installed: false,
        installedVersion: null,
        pinnedVersion: sanitizeText(ver),
      });
    }
  }

  return Array.from(byId.values()).sort((a, b) => {
    if (a.installed !== b.installed) return a.installed ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

function getIgnorePickerItems(sm) {
  const ignoredSet = new Set(Array.isArray(sm?.configSnapshot?.ignoredHarnesses) ? sm.configSnapshot.ignoredHarnesses : []);
  const byId = new Map();

  for (const h of sm?.harnesses || []) {
    if (!h || !h.id) continue;
    byId.set(h.id, {
      id: h.id,
      name: sanitizeText(h.name || h.id),
      installed: h.installed !== undefined ? Boolean(h.installed) : Boolean(h.installedVersion),
      installedVersion: h.installedVersion ? sanitizeText(h.installedVersion) : null,
      ignored: ignoredSet.has(h.id),
    });
  }

  for (const id of ignoredSet) {
    if (!byId.has(id)) {
      byId.set(id, {
        id,
        name: sanitizeText(id),
        installed: false,
        installedVersion: null,
        ignored: true,
      });
    }
  }

  return Array.from(byId.values()).sort((a, b) => {
    if (a.installed !== b.installed) return a.installed ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

function computeScrollWindow(selected, totalItems, maxVisible, prevScrollStart = 0) {
  if (totalItems <= 0 || maxVisible <= 0) {
    return { selected: 0, scrollStart: 0, visibleCount: 0 };
  }
  const sel = Math.max(0, Math.min(selected || 0, totalItems - 1));
  const cap = Math.max(1, Math.min(totalItems, maxVisible));
  let start = Math.max(0, Math.min(prevScrollStart || 0, Math.max(0, totalItems - cap)));
  if (sel < start) start = sel;
  if (sel >= start + cap) start = sel - cap + 1;
  start = Math.max(0, Math.min(start, Math.max(0, totalItems - cap)));
  return { selected: sel, scrollStart: start, visibleCount: Math.min(cap, totalItems - start) };
}

function getBoxDimensions(totalW, totalH) {
  const safeW = Math.max(6, Number.isFinite(totalW) ? Math.floor(totalW) : 80);
  const safeH = Math.max(5, Number.isFinite(totalH) ? Math.floor(totalH) : 24);
  const preferredW = Math.min(86, Math.max(64, safeW - 6));
  const boxW = Math.max(6, Math.min(safeW, preferredW));
  const innerW = Math.max(4, boxW - 2);
  const maxInnerH = Math.max(3, safeH - 2);
  return { boxW, innerW, maxBoxH: safeH, maxInnerH };
}

function ruleLine(innerW) {
  return ' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2)));
}

function formatMainValue(row, valMaxW) {
  switch (row.kind) {
    case 'boolean':
      return row.value
        ? theme.ok(c.bold(`${icons.ok} ON`))
        : theme.muted(`${icons.avail} OFF`);
    case 'enum':
      return theme.accent2(`◂ ${row.displayValue} ▸`);
    case 'theme':
      return `${theme.accent(truncateVisible(row.displayValue, Math.max(8, valMaxW - 5)))} ${theme.muted('[t]')}`;
    case 'url':
      return row.value
        ? theme.accent2(truncateVisible(row.displayValue, Math.max(8, valMaxW)))
        : theme.muted('Default (GitHub)');
    case 'pin-picker':
      return Object.keys(row.value || {}).length > 0
        ? `${theme.accent2(row.displayValue)} ${theme.muted('▸')}`
        : `${theme.muted('None')} ${theme.muted('▸')}`;
    case 'ignore-picker':
      return Array.isArray(row.value) && row.value.length > 0
        ? `${theme.warn(row.displayValue)} ${theme.muted('▸')}`
        : `${theme.muted('None')} ${theme.muted('▸')}`;
    case 'config-file': {
      const count = Array.isArray(row.value) ? row.value.length : Object.keys(row.value || {}).length;
      const badge = count > 0 ? theme.accent2(row.displayValue) : theme.muted(row.displayValue);
      return `${badge} ${theme.muted('· [o]')}`;
    }
    case 'reset':
      return `${theme.err(`${icons.warn} ${row.displayValue}`)} ${theme.muted('[R]')}`;
    default:
      return theme.subtle(truncateVisible(String(row.displayValue || ''), valMaxW));
  }
}

function buildMainView(sm, dims, currentThemeName) {
  const { boxW, innerW, maxBoxH, maxInnerH } = dims;
  const rows = getSettingsRows(sm, currentThemeName);
  const cfgPath = sanitizeText(getConfigPath());

  // Layout budget inside innerH:
  //   header (1) + rule (1) + rows (N) + rule (1) + hint (1) + footer (1) = N + 5
  const showHintLine = maxInnerH >= 8;
  const fixedLines = showHintLine ? 5 : 4;
  const maxVisible = Math.max(1, Math.min(rows.length, maxInnerH - fixedLines));
  const win = computeScrollWindow(sm.selected, rows.length, maxVisible, sm.scrollStart);
  const visible = rows.slice(win.scrollStart, win.scrollStart + win.visibleCount);
  const activeRow = rows[win.selected];

  const headerText =
    innerW >= 62
      ? ` ${theme.subtle('Instant save ·')} ${theme.muted(cfgPath)}`
      : ` ${theme.subtle('Settings · changes save immediately')}`;
  const content = [truncateVisible(headerText, innerW), ruleLine(innerW)];

  const labelW = Math.min(28, Math.max(16, Math.floor(innerW * 0.44)));
  const valMaxW = Math.max(8, innerW - 3 - labelW - 1);

  for (let i = 0; i < visible.length; i++) {
    const idx = win.scrollStart + i;
    const row = visible[i];
    const isSel = idx === win.selected;
    const prefix = isSel ? theme.accent(` ${icons.pointer} `) : '   ';
    const rawLabel = truncateVisible(row.label, labelW - 1);
    const labelStyled =
      row.kind === 'reset'
        ? isSel
          ? c.bold(theme.err(rawLabel))
          : theme.err(rawLabel)
        : isSel
          ? c.bold(theme.text(rawLabel))
          : theme.text(rawLabel);
    const valStyled = formatMainValue(row, valMaxW);
    const line = prefix + padRight(labelStyled, labelW) + valStyled;
    content.push(isSel ? paintSelectedRow(line, innerW) : truncateVisible(line, innerW));
  }

  content.push(ruleLine(innerW));
  if (showHintLine) {
    content.push(' ' + truncateVisible(theme.subtle(activeRow?.hint || ''), Math.max(1, innerW - 2)));
  }
  const footer =
    innerW >= 68
      ? ` ${theme.keyCap('Enter')} ${theme.ok('toggle/edit')}  ${theme.keyCap('←→')} ${theme.subtle('cycle')}  ${theme.keyCap('o')} ${theme.subtle('config.json')}  ${theme.keyCap('R')} ${theme.warn('reset')}  ${theme.keyCap('Esc')} ${theme.subtle('close')}`
      : ` ${theme.keyCap('Enter')} ${theme.ok('edit')}  ${theme.keyCap('o')} ${theme.subtle('file')}  ${theme.keyCap('R')} ${theme.warn('reset')}  ${theme.keyCap('Esc')} ${theme.subtle('close')}`;
  content.push(truncateVisible(footer, innerW));

  const clipped = content.slice(0, maxInnerH);
  return {
    lines: renderBox({
      title: c.bold(theme.accent('Settings')),
      rightTitle: theme.muted(`${win.selected + 1}/${rows.length}`),
      width: boxW,
      height: Math.min(maxBoxH, clipped.length + 2),
      content: clipped,
      focused: true,
    }),
    scrollStart: win.scrollStart,
    visibleCount: win.visibleCount,
    firstItemOffset: 3, // top border (1) + header (1) + rule (1)
  };
}

/**
 * Return the item count for the active scrollable list in the Settings modal.
 */
export function getSettingsModalListLength(sm) {
  if (!sm) return 0;
  if (sm.mode === 'pick-pin') return getPinPickerItems(sm).length;
  if (sm.mode === 'pick-ignore') return getIgnorePickerItems(sm).length;
  if (!sm.mode || sm.mode === 'main') return getSettingsRows(sm).length;
  return 0;
}

/**
 * Clamp and move the active list selection/scroll state for mouse wheel scrolling
 * across all 3 scrollable Settings lists (main, pinned harnesses, ignored harnesses).
 * Returns true if the current mode is a scrollable list.
 */
export function scrollSettingsModal(sm, delta = 0) {
  if (!sm) return false;
  const step = Number.isFinite(delta) ? Math.trunc(delta) : 0;
  const mode = sm.mode || 'main';
  if (mode === 'main') {
    const count = getSettingsRows(sm).length;
    if (count <= 0) {
      sm.selected = 0;
      sm.scrollStart = 0;
      return true;
    }
    const cur = Math.max(0, Math.min(Number.isFinite(sm.selected) ? Math.floor(sm.selected) : 0, count - 1));
    sm.selected = Math.max(0, Math.min(cur + step, count - 1));
    sm.scrollStart = Math.max(0, Math.min(Number.isFinite(sm.scrollStart) ? Math.floor(sm.scrollStart) : 0, count - 1));
    return true;
  }
  if (mode === 'pick-pin' || mode === 'pick-ignore') {
    const count = mode === 'pick-pin' ? getPinPickerItems(sm).length : getIgnorePickerItems(sm).length;
    if (count <= 0) {
      sm.subSelected = 0;
      sm.subScrollStart = 0;
      return true;
    }
    const cur = Math.max(0, Math.min(Number.isFinite(sm.subSelected) ? Math.floor(sm.subSelected) : 0, count - 1));
    sm.subSelected = Math.max(0, Math.min(cur + step, count - 1));
    sm.subScrollStart = Math.max(0, Math.min(Number.isFinite(sm.subScrollStart) ? Math.floor(sm.subScrollStart) : 0, count - 1));
    return true;
  }
  return false;
}

function buildEditUrlView(sm, dims) {
  const { boxW, innerW, maxBoxH, maxInnerH } = dims;
  const rawBuf = sanitizeText(sm.inputBuffer || '');
  const fieldW = Math.max(8, innerW - 6);
  let displayBuf = rawBuf;
  if (visibleLength(displayBuf) > fieldW - 1) {
    // Keep the trailing end of the URL visible alongside the cursor
    const chars = Array.from(displayBuf);
    let tail = '';
    let w = 1; // reserve 1 cell for leading ellipsis
    for (let i = chars.length - 1; i >= 0; i--) {
      const cw = visibleLength(chars[i]);
      if (w + cw > fieldW - 1) break;
      tail = chars[i] + tail;
      w += cw;
    }
    displayBuf = '…' + tail;
  }

  const savedUrl =
    typeof sm?.configSnapshot?.registryUrl === 'string' && sm.configSnapshot.registryUrl.trim()
      ? sm.configSnapshot.registryUrl.trim()
      : '';
  const currentMasked = savedUrl
    ? `${redactRegistryUrl(savedUrl)}${hasRedactedUrlParts(savedUrl) ? ' (masked)' : ''}`
    : 'Default (GitHub)';

  const cursor = theme.accent('▌');
  const inputLine = ` ${theme.accent(icons.pointer)} ${c.bold(theme.text(displayBuf))}${cursor}`;

  const content = [
    truncateVisible(` ${theme.subtle('Enter a replacement https:// URL (blank or Esc keeps current unchanged).')}`, innerW),
    ruleLine(innerW),
    truncateVisible(
      ` ${theme.muted('Current:')} ${savedUrl ? theme.accent2(currentMasked) : theme.subtle(currentMasked)}`,
      innerW
    ),
    truncateVisible(` ${theme.muted('Default:')} ${theme.subtle(DEFAULT_REGISTRY_URL)}`, innerW),
    truncateVisible(` ${theme.muted('New Registry URL (blank keeps current):')}`, innerW),
    paintSelectedRow(inputLine, innerW),
  ];

  if (sm.inputError) {
    const errLines = wrapText(sm.inputError, Math.max(10, innerW - 4)).slice(0, 2);
    for (let i = 0; i < errLines.length; i++) {
      const prefix = i === 0 ? `${icons.error} ` : '  ';
      content.push(truncateVisible(` ${theme.err(c.bold(prefix + errLines[i]))}`, innerW));
    }
  } else {
    content.push(
      truncateVisible(
        ` ${theme.muted('Paste supported · Blank/Esc keeps current · Backspace/r in list resets default.')}`,
        innerW
      )
    );
  }

  content.push(ruleLine(innerW));
  content.push(
    truncateVisible(
      ` ${theme.keyCap('Enter')} ${c.bold(theme.ok('Save / Keep'))}   ${theme.keyCap('Ctrl+U')} ${theme.subtle('Clear')}   ${theme.keyCap('Esc')} ${theme.subtle('Cancel')}`,
      innerW
    )
  );

  // If viewport is extremely short, always preserve header + input + error + footer
  let clipped = content;
  if (clipped.length > maxInnerH) {
    const essential = [
      content[0],
      paintSelectedRow(inputLine, innerW),
      sm.inputError ? truncateVisible(` ${theme.err(c.bold(`${icons.error} ${sanitizeText(sm.inputError)}`))}`, innerW) : null,
      content[content.length - 1],
    ].filter(Boolean);
    clipped = essential.slice(0, maxInnerH);
  }

  return {
    lines: renderBox({
      title: c.bold(theme.accent('Settings · Custom Registry URL')),
      rightTitle: theme.muted('https:// only'),
      width: boxW,
      height: Math.min(maxBoxH, clipped.length + 2),
      content: clipped,
      focused: true,
    }),
    scrollStart: 0,
    visibleCount: 0,
    firstItemOffset: 0,
  };
}

function buildPinPickerView(sm, dims) {
  const { boxW, innerW, maxBoxH, maxInnerH } = dims;
  const items = getPinPickerItems(sm);
  const pinnedCount = Object.keys(sm?.configSnapshot?.pinnedVersions || {}).length;
  const fixedLines = 4; // header + rule + rule + footer
  const maxVisible = Math.max(1, Math.min(Math.max(1, items.length), maxInnerH - fixedLines));
  const win = computeScrollWindow(sm.subSelected, items.length, maxVisible, sm.subScrollStart);
  const visible = items.slice(win.scrollStart, win.scrollStart + win.visibleCount);

  const content = [
    truncateVisible(` ${theme.subtle('Pin an installed version to skip updates. Enter/Space toggles pin.')}`, innerW),
    ruleLine(innerW),
  ];

  if (items.length === 0) {
    content.push(truncateVisible(`   ${theme.muted('No installed or pinned harnesses detected.')}`, innerW));
  } else {
    const badgeW = 7;
    const nameW = Math.min(24, Math.max(12, Math.floor((innerW - 12) * 0.45)));
    for (let i = 0; i < visible.length; i++) {
      const idx = win.scrollStart + i;
      const item = visible[i];
      const isSel = idx === win.selected;
      const prefix = isSel ? theme.accent(` ${icons.pointer} `) : '   ';
      const badge = item.pinnedVersion ? theme.accent2(c.bold('[PIN]')) : theme.muted('[ - ]');
      const nameTxt = isSel ? c.bold(theme.text(truncateVisible(item.name, nameW - 1))) : theme.text(truncateVisible(item.name, nameW - 1));
      let detail;
      if (item.pinnedVersion) {
        const diff =
          item.installedVersion && item.installedVersion !== item.pinnedVersion
            ? theme.muted(` (installed v${item.installedVersion})`)
            : '';
        detail = theme.accent2(`pinned v${item.pinnedVersion}`) + diff;
      } else if (item.installedVersion) {
        detail = theme.subtle(`installed v${item.installedVersion}`);
      } else {
        detail = theme.muted('version unknown');
      }
      const line = prefix + padRight(badge, badgeW) + padRight(nameTxt, nameW) + detail;
      content.push(isSel ? paintSelectedRow(line, innerW) : truncateVisible(line, innerW));
    }
  }

  content.push(ruleLine(innerW));
  content.push(
    truncateVisible(
      ` ${theme.keyCap('↑↓')} ${theme.subtle('select')}   ${theme.keyCap('Enter')}/${theme.keyCap('Space')} ${c.bold(theme.ok('pin / unpin'))}   ${theme.keyCap('Esc')} ${theme.subtle('back')}`,
      innerW
    )
  );

  const clipped = content.slice(0, maxInnerH);
  return {
    lines: renderBox({
      title: c.bold(theme.accent('Settings · Pinned Versions')),
      rightTitle: theme.muted(
        items.length > 0 ? `${pinnedCount} pinned · ${win.selected + 1}/${items.length}` : '0 items'
      ),
      width: boxW,
      height: Math.min(maxBoxH, clipped.length + 2),
      content: clipped,
      focused: true,
    }),
    scrollStart: win.scrollStart,
    visibleCount: win.visibleCount,
    firstItemOffset: 3,
  };
}

function buildIgnorePickerView(sm, dims) {
  const { boxW, innerW, maxBoxH, maxInnerH } = dims;
  const items = getIgnorePickerItems(sm);
  const ignoredCount = Array.isArray(sm?.configSnapshot?.ignoredHarnesses)
    ? sm.configSnapshot.ignoredHarnesses.length
    : 0;
  const fixedLines = 4;
  const maxVisible = Math.max(1, Math.min(Math.max(1, items.length), maxInnerH - fixedLines));
  const win = computeScrollWindow(sm.subSelected, items.length, maxVisible, sm.subScrollStart);
  const visible = items.slice(win.scrollStart, win.scrollStart + win.visibleCount);

  const content = [
    truncateVisible(` ${theme.subtle('Hide harnesses from update checks and bulk actions. Enter/Space toggles.')}`, innerW),
    ruleLine(innerW),
  ];

  if (items.length === 0) {
    content.push(truncateVisible(`   ${theme.muted('No harnesses available to configure.')}`, innerW));
  } else {
    const checkW = 5;
    const nameW = Math.min(24, Math.max(12, Math.floor((innerW - 12) * 0.45)));
    const stateW = 10;
    for (let i = 0; i < visible.length; i++) {
      const idx = win.scrollStart + i;
      const item = visible[i];
      const isSel = idx === win.selected;
      const prefix = isSel ? theme.accent(` ${icons.pointer} `) : '   ';
      const box = item.ignored ? theme.warn(c.bold('[x]')) : theme.muted('[ ]');
      const nameTxt = isSel ? c.bold(theme.text(truncateVisible(item.name, nameW - 1))) : theme.text(truncateVisible(item.name, nameW - 1));
      const stateTxt = item.ignored ? theme.warn('hidden') : theme.ok('visible');
      const verTxt = item.installedVersion
        ? theme.subtle(`v${item.installedVersion}`)
        : item.installed
          ? theme.subtle('installed')
          : theme.muted('not installed');
      const line = prefix + padRight(box, checkW) + padRight(nameTxt, nameW) + padRight(stateTxt, stateW) + verTxt;
      content.push(isSel ? paintSelectedRow(line, innerW) : truncateVisible(line, innerW));
    }
  }

  content.push(ruleLine(innerW));
  content.push(
    truncateVisible(
      ` ${theme.keyCap('↑↓')} ${theme.subtle('select')}   ${theme.keyCap('Enter')}/${theme.keyCap('Space')} ${c.bold(theme.ok('hide / unhide'))}   ${theme.keyCap('Esc')} ${theme.subtle('back')}`,
      innerW
    )
  );

  const clipped = content.slice(0, maxInnerH);
  return {
    lines: renderBox({
      title: c.bold(theme.accent('Settings · Ignored Harnesses')),
      rightTitle: theme.muted(
        items.length > 0 ? `${ignoredCount} hidden · ${win.selected + 1}/${items.length}` : '0 items'
      ),
      width: boxW,
      height: Math.min(maxBoxH, clipped.length + 2),
      content: clipped,
      focused: true,
    }),
    scrollStart: win.scrollStart,
    visibleCount: win.visibleCount,
    firstItemOffset: 3,
  };
}

function buildConfirmResetView(sm, dims) {
  const { boxW, innerW, maxBoxH, maxInnerH } = dims;
  const cfg = sm?.configSnapshot || DEFAULT_CONFIG;
  const sel = sm.confirmSelected === 0 ? 0 : 1; // 0 = Reset, 1 = Cancel

  const pinnedCount = Object.keys(cfg.pinnedVersions || {}).length;
  const ignoredCount = Array.isArray(cfg.ignoredHarnesses) ? cfg.ignoredHarnesses.length : 0;
  const customCount = Array.isArray(cfg.customHarnesses) ? cfg.customHarnesses.length : 0;
  const overrideCount = Object.keys(cfg.updateOverrides || {}).length;
  const cfgPath = sanitizeText(getConfigPath());

  const impactParts = [];
  if (cfg.registryUrl) impactParts.push('custom registry URL');
  if (pinnedCount > 0) impactParts.push(`${pinnedCount} pinned version(s)`);
  if (ignoredCount > 0) impactParts.push(`${ignoredCount} ignored harness(es)`);
  if (customCount > 0) impactParts.push(`${customCount} custom harness(es)`);
  if (overrideCount > 0) impactParts.push(`${overrideCount} update override(s)`);
  const impactText =
    impactParts.length > 0
      ? `Clears: ${impactParts.join(', ')}, and restores all display & detection defaults.`
      : 'Restores all 11 settings (theme, icons, mouse, Discover cap, detection, backup) to factory defaults.';

  const content = [
    '',
    truncateVisible(` ${theme.warn(c.bold(`${icons.warn} Reset all settings in config.json to defaults?`))}`, innerW),
    truncateVisible(` ${theme.muted('Target:')} ${theme.subtle(cfgPath)}`, innerW),
    '',
  ];

  for (const wrapped of wrapText(impactText, Math.max(12, innerW - 2)).slice(0, 3)) {
    content.push(' ' + theme.subtle(wrapped));
  }

  content.push('');
  content.push(ruleLine(innerW));

  const yesBtn =
    sel === 0
      ? theme.tabActive(` ${icons.pointer} [y] Reset to Defaults `)
      : ` ${theme.keyCap('y')} ${theme.err('Reset to Defaults')} `;
  const noBtn =
    sel === 1
      ? theme.tabActive(` ${icons.pointer} [n] Cancel `)
      : ` ${theme.keyCap('n')} ${theme.subtle('Cancel')} `;
  content.push(truncateVisible(` ${yesBtn}   ${noBtn}`, innerW));
  content.push(
    truncateVisible(
      ` ${theme.keyCap('←→')} ${theme.subtle('choose')}   ${theme.keyCap('Enter')} ${theme.ok('confirm')}   ${theme.keyCap('Esc')} ${theme.subtle('back')}`,
      innerW
    )
  );

  let clipped = content;
  if (clipped.length > maxInnerH) {
    clipped = [
      content[1],
      content[content.length - 3],
      content[content.length - 2],
      content[content.length - 1],
    ].slice(0, maxInnerH);
  }

  return {
    lines: renderBox({
      title: c.bold(theme.warn('Confirm · Reset All Settings')),
      rightTitle: theme.muted('config.json'),
      width: boxW,
      height: Math.min(maxBoxH, clipped.length + 2),
      content: clipped,
      focused: true,
    }),
    scrollStart: 0,
    visibleCount: 0,
    firstItemOffset: 0,
  };
}

/**
 * Pure renderer for the unified [,] Settings modal across all 5 modes.
 * Strictly bounded to totalW x totalH and NO_COLOR-safe.
 */
export function buildSettingsModal(sm, totalW, totalH, currentThemeName) {
  const state = sm || createSettingsModalState(DEFAULT_CONFIG, []);
  const dims = getBoxDimensions(totalW, totalH);

  switch (state.mode) {
    case 'edit-url':
      return buildEditUrlView(state, dims);
    case 'pick-pin':
      return buildPinPickerView(state, dims);
    case 'pick-ignore':
      return buildIgnorePickerView(state, dims);
    case 'confirm-reset':
      return buildConfirmResetView(state, dims);
    case 'main':
    default:
      return buildMainView(state, dims, currentThemeName);
  }
}

function cycleEnumValue(options, currentValue, delta) {
  const idx = options.indexOf(currentValue);
  if (idx >= 0) {
    return options[(idx + delta + options.length) % options.length];
  }
  // If a numeric config has a custom value outside the preset steps, snap smoothly
  if (typeof currentValue === 'number' && options.every((v) => typeof v === 'number')) {
    const positive = options.filter((v) => v > 0).sort((a, b) => a - b);
    if (delta > 0) {
      const next = positive.find((v) => v > currentValue);
      return next !== undefined ? next : 0;
    }
    const prev = [...positive].reverse().find((v) => v < currentValue);
    return prev !== undefined ? prev : positive[0];
  }
  return options[0];
}

function sanitizeEditableText(text) {
  return sanitizeText(text)
    .replace(/[\r\n\t]/g, '')
    .replace(/[\x00-\x1f\x7f]/g, '');
}

/**
 * Handle bracketed paste events while the Settings modal is active.
 * Only edits inputBuffer in `edit-url` mode; safely ignored in all other modes
 * so pasted text or newlines never trigger shortcuts or destructive actions.
 */
export function handleSettingsModalPaste(sm, text) {
  if (!sm || sm.mode !== 'edit-url') return false;
  const cleaned = sanitizeEditableText(text);
  if (!cleaned) return true;
  const current = String(sm.inputBuffer || '');
  const remaining = Math.max(0, MAX_URL_INPUT_LEN - current.length);
  if (remaining > 0) {
    sm.inputBuffer = current + cleaned.slice(0, remaining);
  }
  sm.inputError = null;
  return true;
}

function isEscapeKey(key, str) {
  return key?.name === 'escape' || str === '\x1b';
}

function isSpaceKey(key, str) {
  return key?.name === 'space' || str === ' ';
}

function isBackspaceKey(key, str) {
  return key?.name === 'backspace' || str === '\x7f' || str === '\b';
}

function isPrintableInput(str, key) {
  if (typeof str !== 'string' || str.length === 0) return false;
  if (key?.ctrl || key?.meta) return false;
  if (str.startsWith('\x1b')) return false;
  const code = str.charCodeAt(0);
  if (code < 0x20 || code === 0x7f) return false;
  return true;
}

function handleEditUrlKey(sm, str, key, callbacks) {
  if (isEscapeKey(key, str)) {
    sm.mode = 'main';
    sm.inputBuffer = '';
    sm.inputError = null;
    return true;
  }

  if (isEnterKey(key, str)) {
    const trimmed = String(sm.inputBuffer ?? '').trim();
    if (!trimmed) {
      sm.inputBuffer = '';
      sm.inputError = null;
      sm.mode = 'main';
      callbacks?.onNotice?.('info', 'Registry URL unchanged');
      return true;
    }
    const res = validateRegistryUrl(trimmed);
    if (!res.ok) {
      sm.inputError = res.error;
      return true;
    }
    sm.configSnapshot.registryUrl = res.value;
    sm.inputBuffer = '';
    sm.inputError = null;
    sm.mode = 'main';
    const safeUrl = res.value ? redactRegistryUrl(res.value) : null;
    callbacks?.onSavePatch?.({ registryUrl: res.value });
    callbacks?.onNotice?.(
      'ok',
      safeUrl ? `Saved custom registry URL (${safeUrl})` : 'Reset registry URL to default'
    );
    return true;
  }

  if (key?.ctrl && key?.name === 'u') {
    sm.inputBuffer = '';
    sm.inputError = null;
    return true;
  }

  if (key?.ctrl && key?.name === 'w') {
    const cur = String(sm.inputBuffer || '');
    sm.inputBuffer = cur.replace(/[^\s/]+[/\s]*$/, '');
    sm.inputError = null;
    return true;
  }

  if (isBackspaceKey(key, str)) {
    const chars = Array.from(String(sm.inputBuffer || ''));
    chars.pop();
    sm.inputBuffer = chars.join('');
    sm.inputError = null;
    return true;
  }

  // Strictly route ALL printable characters (including q, j, k, /, r, R, o) into inputBuffer
  if (isPrintableInput(str, key)) {
    const cleaned = sanitizeEditableText(str);
    if (cleaned) {
      const current = String(sm.inputBuffer || '');
      const remaining = Math.max(0, MAX_URL_INPUT_LEN - current.length);
      if (remaining > 0) {
        sm.inputBuffer = current + cleaned.slice(0, remaining);
      }
      sm.inputError = null;
    }
    return true;
  }

  return true;
}

function handlePinPickerKey(sm, str, key, callbacks) {
  const items = getPinPickerItems(sm);

  if (isEscapeKey(key, str) || isLeftKey(key) || str === 'q') {
    sm.mode = 'main';
    return true;
  }

  if (items.length === 0) return true;

  if (isUpKey(key) || str === 'k') {
    sm.subSelected = Math.max(0, (sm.subSelected || 0) - 1);
    return true;
  }
  if (isDownKey(key) || str === 'j') {
    sm.subSelected = Math.min(items.length - 1, (sm.subSelected || 0) + 1);
    return true;
  }
  if (key?.name === 'pageup') {
    sm.subSelected = Math.max(0, (sm.subSelected || 0) - 6);
    return true;
  }
  if (key?.name === 'pagedown') {
    sm.subSelected = Math.min(items.length - 1, (sm.subSelected || 0) + 6);
    return true;
  }
  if (key?.name === 'home') {
    sm.subSelected = 0;
    return true;
  }
  if (key?.name === 'end') {
    sm.subSelected = items.length - 1;
    return true;
  }

  const selIdx = Math.max(0, Math.min(sm.subSelected || 0, items.length - 1));
  const item = items[selIdx];

  if (isEnterKey(key, str) || isSpaceKey(key, str)) {
    const nextPinned = { ...(sm.configSnapshot.pinnedVersions || {}) };
    if (nextPinned[item.id]) {
      delete nextPinned[item.id];
      sm.configSnapshot.pinnedVersions = nextPinned;
      callbacks?.onSavePatch?.({ pinnedVersions: nextPinned });
      callbacks?.onNotice?.('ok', `Unpinned ${item.name}`);
    } else if (item.installedVersion && item.installedVersion !== 'unknown' && item.installedVersion !== '—') {
      nextPinned[item.id] = item.installedVersion;
      sm.configSnapshot.pinnedVersions = nextPinned;
      callbacks?.onSavePatch?.({ pinnedVersions: nextPinned });
      callbacks?.onNotice?.('ok', `Pinned ${item.name} at v${item.installedVersion}`);
    } else {
      callbacks?.onNotice?.('warn', `${item.name} has no detected installed version to pin`);
    }
    return true;
  }

  return true;
}

function handleIgnorePickerKey(sm, str, key, callbacks) {
  const items = getIgnorePickerItems(sm);

  if (isEscapeKey(key, str) || isLeftKey(key) || str === 'q') {
    sm.mode = 'main';
    return true;
  }

  if (items.length === 0) return true;

  if (isUpKey(key) || str === 'k') {
    sm.subSelected = Math.max(0, (sm.subSelected || 0) - 1);
    return true;
  }
  if (isDownKey(key) || str === 'j') {
    sm.subSelected = Math.min(items.length - 1, (sm.subSelected || 0) + 1);
    return true;
  }
  if (key?.name === 'pageup') {
    sm.subSelected = Math.max(0, (sm.subSelected || 0) - 6);
    return true;
  }
  if (key?.name === 'pagedown') {
    sm.subSelected = Math.min(items.length - 1, (sm.subSelected || 0) + 6);
    return true;
  }
  if (key?.name === 'home') {
    sm.subSelected = 0;
    return true;
  }
  if (key?.name === 'end') {
    sm.subSelected = items.length - 1;
    return true;
  }

  const selIdx = Math.max(0, Math.min(sm.subSelected || 0, items.length - 1));
  const item = items[selIdx];

  if (isEnterKey(key, str) || isSpaceKey(key, str)) {
    const current = Array.isArray(sm.configSnapshot.ignoredHarnesses) ? sm.configSnapshot.ignoredHarnesses : [];
    const exists = current.includes(item.id);
    const nextIgnored = exists ? current.filter((id) => id !== item.id) : [...current, item.id];
    sm.configSnapshot.ignoredHarnesses = nextIgnored;
    callbacks?.onSavePatch?.({ ignoredHarnesses: nextIgnored });
    callbacks?.onNotice?.('ok', exists ? `Unhid ${item.name}` : `Hid ${item.name}`);
    return true;
  }

  return true;
}

function handleConfirmResetKey(sm, str, key, callbacks) {
  if (typeof sm.confirmSelected !== 'number') sm.confirmSelected = 1;

  if (isLeftKey(key) || isUpKey(key) || str === 'h' || str === 'k') {
    sm.confirmSelected = 0;
    return true;
  }
  if (isRightKey(key) || isDownKey(key) || str === 'l' || str === 'j') {
    sm.confirmSelected = 1;
    return true;
  }
  if (key?.name === 'tab' || str === '\t') {
    sm.confirmSelected = sm.confirmSelected === 0 ? 1 : 0;
    return true;
  }

  const confirmed =
    str === 'y' || str === 'Y' || ((isEnterKey(key, str) || isSpaceKey(key, str)) && sm.confirmSelected === 0);
  if (confirmed) {
    const fresh = cloneConfigSnapshot(DEFAULT_CONFIG);
    sm.configSnapshot = fresh;
    sm.mode = 'main';
    sm.confirmSelected = 1;
    if (typeof callbacks?.onResetAll === 'function') {
      callbacks.onResetAll();
    } else {
      callbacks?.onSavePatch?.(cloneConfigSnapshot(DEFAULT_CONFIG));
    }
    callbacks?.onNotice?.('ok', 'Reset all settings to defaults');
    return true;
  }

  const cancelled =
    str === 'n' ||
    str === 'N' ||
    str === 'q' ||
    isEscapeKey(key, str) ||
    ((isEnterKey(key, str) || isSpaceKey(key, str)) && sm.confirmSelected === 1);
  if (cancelled) {
    sm.mode = 'main';
    sm.confirmSelected = 1;
    return true;
  }

  return true;
}

function handleMainKey(sm, str, key, callbacks) {
  const rows = getSettingsRows(sm);

  if (isEscapeKey(key, str) || str === 'q' || str === ',') {
    callbacks?.onClose?.();
    return true;
  }

  if (isUpKey(key) || str === 'k') {
    sm.selected = Math.max(0, (sm.selected || 0) - 1);
    return true;
  }
  if (isDownKey(key) || str === 'j') {
    sm.selected = Math.min(rows.length - 1, (sm.selected || 0) + 1);
    return true;
  }
  if (key?.name === 'pageup') {
    sm.selected = Math.max(0, (sm.selected || 0) - 5);
    return true;
  }
  if (key?.name === 'pagedown') {
    sm.selected = Math.min(rows.length - 1, (sm.selected || 0) + 5);
    return true;
  }
  if (key?.name === 'home') {
    sm.selected = 0;
    return true;
  }
  if (key?.name === 'end') {
    sm.selected = rows.length - 1;
    return true;
  }

  if (str === 'o') {
    callbacks?.onOpenConfigFile?.();
    return true;
  }
  if (str === 'R') {
    sm.mode = 'confirm-reset';
    sm.confirmSelected = 1;
    return true;
  }
  if (str === 't') {
    callbacks?.onOpenThemeSelector?.();
    return true;
  }

  const selIdx = Math.max(0, Math.min(sm.selected || 0, rows.length - 1));
  const row = rows[selIdx];
  if (!row) return true;

  if (row.kind === 'boolean') {
    if (isEnterKey(key, str) || isSpaceKey(key, str) || isLeftKey(key) || isRightKey(key)) {
      const nextVal = !Boolean(sm.configSnapshot[row.key]);
      sm.configSnapshot[row.key] = nextVal;
      callbacks?.onSavePatch?.({ [row.key]: nextVal });
      callbacks?.onNotice?.('ok', `${row.label}: ${nextVal ? 'ON' : 'OFF'}`);
    }
    return true;
  }

  if (row.kind === 'enum') {
    const forward = isEnterKey(key, str) || isSpaceKey(key, str) || isRightKey(key);
    const backward = isLeftKey(key);
    if (forward || backward) {
      const nextVal = cycleEnumValue(row.options, row.value, forward ? 1 : -1);
      sm.configSnapshot[row.key] = nextVal;
      callbacks?.onSavePatch?.({ [row.key]: nextVal });
      const labelVal = row.key === 'discoverLimitPerCategory' ? formatDiscoverLimit(nextVal) : String(nextVal);
      callbacks?.onNotice?.('ok', `${row.label}: ${labelVal}`);
    }
    return true;
  }

  if (row.kind === 'theme') {
    if (isEnterKey(key, str) || isSpaceKey(key, str) || isRightKey(key)) {
      callbacks?.onOpenThemeSelector?.();
    }
    return true;
  }

  if (row.kind === 'url') {
    if (isEnterKey(key, str) || isSpaceKey(key, str)) {
      sm.mode = 'edit-url';
      // Never prefill with the raw saved URL so embedded userinfo/query credentials remain masked
      sm.inputBuffer = '';
      sm.inputError = null;
      return true;
    }
    if (isBackspaceKey(key, str) || str === 'r') {
      if (sm.configSnapshot.registryUrl) {
        sm.configSnapshot.registryUrl = null;
        callbacks?.onSavePatch?.({ registryUrl: null });
        callbacks?.onNotice?.('ok', 'Registry URL reset to default');
      } else {
        callbacks?.onNotice?.('info', 'Registry URL is already set to default');
      }
      return true;
    }
    return true;
  }

  if (row.kind === 'pin-picker') {
    if (isEnterKey(key, str) || isSpaceKey(key, str) || isRightKey(key)) {
      sm.mode = 'pick-pin';
      sm.subSelected = 0;
      sm.subScrollStart = 0;
    }
    return true;
  }

  if (row.kind === 'ignore-picker') {
    if (isEnterKey(key, str) || isSpaceKey(key, str) || isRightKey(key)) {
      sm.mode = 'pick-ignore';
      sm.subSelected = 0;
      sm.subScrollStart = 0;
    }
    return true;
  }

  if (row.kind === 'config-file') {
    if (isEnterKey(key, str) || isSpaceKey(key, str)) {
      callbacks?.onOpenConfigFile?.();
    }
    return true;
  }

  if (row.kind === 'reset') {
    if (isEnterKey(key, str) || isSpaceKey(key, str)) {
      sm.mode = 'confirm-reset';
      sm.confirmSelected = 1;
    }
    return true;
  }

  return true;
}

/**
 * Pure/clean keyboard dispatcher for the Settings modal across all 5 modes.
 *
 * @param {ReturnType<typeof createSettingsModalState>} sm
 * @param {string | undefined} str
 * @param {import('node:readline').Key | undefined} key
 * @param {{
 *   onSavePatch?: (patch: Record<string, unknown>) => void,
 *   onOpenThemeSelector?: () => void,
 *   onOpenConfigFile?: () => void,
 *   onResetAll?: () => void,
 *   onClose?: () => void,
 *   onNotice?: (level: string, text: string) => void,
 * }} [callbacks]
 */
export function handleSettingsModalKey(sm, str, key, callbacks = {}) {
  if (!sm) return false;
  switch (sm.mode) {
    case 'edit-url':
      return handleEditUrlKey(sm, str, key, callbacks);
    case 'pick-pin':
      return handlePinPickerKey(sm, str, key, callbacks);
    case 'pick-ignore':
      return handleIgnorePickerKey(sm, str, key, callbacks);
    case 'confirm-reset':
      return handleConfirmResetKey(sm, str, key, callbacks);
    case 'main':
    default:
      return handleMainKey(sm, str, key, callbacks);
  }
}
