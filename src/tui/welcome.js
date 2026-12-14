import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG } from '../config.js';
import { compareSemver } from '../versions.js';
import {
  c,
  theme,
  BOX,
  icons,
  getIconMode,
  getUiGlyphs,
  padRight,
  truncateVisible,
  visibleLength,
  paintSelectedRow,
  wrapText,
  asciiFold,
  renderBox,
  sanitizeText,
  getTheme,
  listThemes,
} from '../ansi.js';
import { isEnterKey, isUpKey, isDownKey, isLeftKey, isRightKey } from './input.js';
import { CHANGELOG_URL, parseFullChangelog, buildOverviewDigest } from './changelog.js';

const MAX_CHANGELOG_BYTES = 256 * 1024;
const TABS = ['Overview', 'This Release', 'Full Changelog'];
const TABS_SHORT = ['Overview', 'Release', 'History'];
const FULL_TAB = 2;
const VIEW_MODE_CHOICES = ['simple', 'full'];
const ICON_CHOICES = ['auto', 'nerd', 'unicode', 'ascii'];
const DEFAULT_CHANGELOG_URL = new URL('../../CHANGELOG.md', import.meta.url);

const FALLBACK_WHATS_NEW_ITEMS = [
  {
    category: 'Highlights',
    text: 'Simple View keeps the default layout focused on Installed and Discover.',
  },
  {
    category: 'Highlights',
    text: 'Press V anytime to toggle between Simple View and Full View.',
  },
  {
    category: 'Highlights',
    text: 'Press P (or ,) to open Preferences for layout, tabs, themes, and icon sets.',
  },
];

function normalizeVersionString(version) {
  if (typeof version !== 'string') return '0.0.0';
  const cleaned = sanitizeText(version).trim().replace(/^v/i, '');
  return cleaned || '0.0.0';
}

/**
 * Pick one release from Keep a Changelog markdown.
 * Priority: exact `## [<targetVersion>]` -> non-empty `## [Unreleased]` -> first non-empty `## [x.y.z]`.
 * Never throws; returns `{ version, date, important, items }` with sanitized plain-text entries.
 */
export function parseChangelogForVersion(markdownText, targetVersion) {
  return selectRelease(parseFullChangelog(markdownText), normalizeVersionString(targetVersion));
}

function selectRelease(releases, version) {
  const targetKey = version.toLowerCase();
  const withItems = releases.filter((r) => r.items.length > 0);
  const chosen =
    withItems.find((r) => r.key === targetKey) ||
    withItems.find((r) => r.key === 'unreleased') ||
    withItems.find((r) => /^\d+\.\d+\.\d+/.test(r.key)) ||
    withItems[0] ||
    null;

  return {
    version,
    date: chosen?.date ?? null,
    important: chosen?.important ?? null,
    items: chosen ? chosen.items : [],
  };
}

/**
 * Read a regular file using a single open file descriptor (zero TOCTOU race) capped at `maxBytes`.
 */
function readFileBoundedSync(filePath, maxBytes = MAX_CHANGELOG_BYTES) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;

    const chunks = [];
    let totalRead = 0;
    const chunkSize = Math.min(16 * 1024, maxBytes);
    const buf = Buffer.alloc(chunkSize);

    while (totalRead < maxBytes) {
      const toRead = Math.min(buf.length, maxBytes - totalRead);
      const bytesRead = fs.readSync(fd, buf, 0, toRead, null);
      if (bytesRead <= 0) break;
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
      totalRead += bytesRead;
    }

    return Buffer.concat(chunks, totalRead).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close failures
      }
    }
  }
}

/**
 * Load the current release and full history offline from the bundled `CHANGELOG.md` (capped at 256 KB).
 * Never throws; returns safe fallback highlights if the file is missing, non-file, or empty.
 */
export function loadBundledWhatsNew(targetVersion, opts = {}) {
  const version = normalizeVersionString(targetVersion);
  let filePath;
  try {
    if (opts?.changelogPath instanceof URL) {
      filePath = fileURLToPath(opts.changelogPath);
    } else if (typeof opts?.changelogPath === 'string' && opts.changelogPath.trim()) {
      filePath = opts.changelogPath;
    } else {
      filePath = fileURLToPath(DEFAULT_CHANGELOG_URL);
    }
  } catch {
    filePath = null;
  }

  if (filePath) {
    const raw = readFileBoundedSync(filePath, MAX_CHANGELOG_BYTES);
    if (typeof raw === 'string') {
      const releases = parseFullChangelog(raw);
      const parsed = selectRelease(releases, version);
      if (parsed.items.length > 0) {
        return { ...parsed, releases };
      }
    }
  }

  return {
    version,
    date: null,
    items: FALLBACK_WHATS_NEW_ITEMS.map((it) => ({ ...it })),
  };
}

/**
 * Decide whether to auto-open the Welcome / What's New card on interactive TUI startup.
 * Returns `'first-run'`, `'whats-new'`, or `null`.
 */
export function determineWelcomeMode({
  config = DEFAULT_CONFIG,
  configExisted = false,
  currentVersion = '0.0.0',
  isInteractive = false,
  isCi = false,
  envNoWelcome = false,
  cliViewOverride = null,
} = {}) {
  if (!isInteractive || isCi || envNoWelcome || cliViewOverride) {
    return null;
  }

  if (!configExisted) {
    return 'first-run';
  }

  if (config?.showWhatsNew === false) {
    return null;
  }

  const lastSeen = config?.lastSeenVersion ?? null;
  if (!lastSeen) {
    return 'whats-new';
  }

  const cmp = compareSemver(currentVersion, lastSeen);
  if (cmp !== null && cmp > 0) {
    return 'whats-new';
  }

  return null;
}

function normalizeItems(items) {
  if (!Array.isArray(items)) return [];
  return items
    .map((it) => ({
      category: sanitizeText(it?.category || 'Highlights'),
      text: sanitizeText(it?.text || ''),
    }))
    .filter((it) => it.text.length > 0);
}

/**
 * Create mutable UI state for the Welcome / What's New card.
 */
export function createWelcomeModalState({
  mode = 'first-run',
  config = DEFAULT_CONFIG,
  whatsNew = null,
  sessionOverrides = null,
  activeTheme = null,
  activeIcons = null,
} = {}) {
  const validMode = mode === 'whats-new' || mode === 'manual' ? mode : 'first-run';
  const cfg = config && typeof config === 'object' && !Array.isArray(config) ? config : DEFAULT_CONFIG;
  const overrides = sessionOverrides && typeof sessionOverrides === 'object' && !Array.isArray(sessionOverrides)
    ? sessionOverrides
    : {};
  const draftViewMode =
    overrides.viewMode === 'simple' || overrides.viewMode === 'full'
      ? overrides.viewMode
      : cfg.viewMode === 'full'
        ? 'full'
        : 'simple';
  const draftTheme =
    typeof activeTheme === 'string' && activeTheme.trim()
      ? activeTheme.trim()
      : typeof overrides.theme === 'string' && overrides.theme.trim()
        ? overrides.theme.trim()
        : typeof cfg.theme === 'string' && cfg.theme.trim()
          ? cfg.theme.trim()
          : getTheme()?.id || DEFAULT_CONFIG.theme;
  const draftIcons =
    typeof activeIcons === 'string' && ICON_CHOICES.includes(activeIcons)
      ? activeIcons
      : typeof overrides.iconOverride === 'string' && ICON_CHOICES.includes(overrides.iconOverride)
        ? overrides.iconOverride
        : typeof overrides.icons === 'string' && ICON_CHOICES.includes(overrides.icons)
          ? overrides.icons
          : ICON_CHOICES.includes(cfg.icons)
            ? cfg.icons
            : DEFAULT_CONFIG.icons;

  const version = normalizeVersionString(whatsNew?.version);
  const date = whatsNew?.date ? sanitizeText(whatsNew.date) : null;
  const important = whatsNew?.important ? sanitizeText(whatsNew.important) : null;
  const items = normalizeItems(whatsNew?.items);
  const releases = Array.isArray(whatsNew?.releases)
    ? whatsNew.releases.map((r) => ({
        version: sanitizeText(r?.version || ''),
        date: r?.date ? sanitizeText(r.date) : null,
        important: r?.important ? sanitizeText(r.important) : null,
        items: normalizeItems(r?.items),
      }))
    : [{ version, date, important, items }];

  return {
    mode: validMode,
    selectedRow: 0,
    draftViewMode,
    draftTheme,
    draftIcons,
    originalViewMode: draftViewMode,
    originalTheme: draftTheme,
    originalIcons: draftIcons,
    changedFields: new Set(),
    whatsNew: { version, date, important, items, releases },
    lastSeenVersion: typeof cfg.lastSeenVersion === 'string' ? cfg.lastSeenVersion : null,
    tab: 0,
    scroll: 0,
  };
}

function estimateMaxScroll(wm) {
  const releases = wm?.tab === FULL_TAB ? wm?.whatsNew?.releases : [wm?.whatsNew];
  const count = (releases || []).reduce((n, r) => n + (r?.items?.length || 0) + 2, 0);
  return Math.max(0, count * 6);
}

/**
 * Clamp and adjust vertical scroll offset for the What's New notes (used by wheel/key handlers).
 */
export function scrollWelcomeModal(wm, delta = 0, maxScroll = null) {
  if (!wm) return 0;
  const limit =
    typeof maxScroll === 'number' && Number.isFinite(maxScroll)
      ? Math.max(0, Math.floor(maxScroll))
      : estimateMaxScroll(wm);
  const next = Math.max(0, Math.min(limit, (wm.scroll || 0) + (Number(delta) || 0)));
  wm.scroll = next;
  return next;
}

function clipLine(str, maxWidth, isAscii) {
  if (maxWidth <= 0) return '';
  if (visibleLength(str) <= maxWidth) return str;
  if (!isAscii) return truncateVisible(str, maxWidth);
  const clipped = truncateVisible(str, maxWidth);
  return clipped.replaceAll('…', '.');
}

/**
 * Return the first variant that fits `maxWidth` unclipped, or the last (shortest) variant clipped (#437).
 */
function fitVariant(variants, maxWidth, isAscii) {
  for (const variant of variants) {
    if (visibleLength(variant) <= maxWidth) return variant;
  }
  return clipLine(variants[variants.length - 1], maxWidth, isAscii);
}

function ruleLine(innerW) {
  return ' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2)));
}

function categoryColor(category) {
  switch (String(category || '').toLowerCase()) {
    case 'added':
      return theme.ok;
    case 'changed':
      return theme.info;
    case 'fixed':
      return theme.accent2;
    case 'security':
      return theme.warn;
    default:
      return theme.accent;
  }
}

function formatIconChoiceLabel(mode) {
  switch (mode) {
    case 'nerd':
      return 'Nerd';
    case 'unicode':
      return 'Unicode';
    case 'ascii':
      return 'ASCII';
    default:
      return 'Auto';
  }
}

function resolveThemeDisplayName(themeId) {
  const all = listThemes();
  const found = Array.isArray(all) ? all.find((t) => t.id === themeId) : null;
  if (found?.name) return sanitizeText(found.name);
  return sanitizeText(themeId || getTheme()?.name || DEFAULT_CONFIG.theme);
}

/** Changelog prose can hold any character; ASCII mode folds what it knows and masks the rest. */
function noteText(text, isAscii) {
  if (!isAscii) return text;
  return asciiFold(text.replaceAll('‹', '<').replaceAll('›', '>')).replace(/[^\x20-\x7e]/g, '?');
}

/** `wrapText` after folding, so widths stay exact. */
function wrapNote(text, width, isAscii) {
  return wrapText(noteText(text, isAscii), width);
}

/** Wrapped bullet with a hanging indent. */
function bulletLines(text, colorFn, innerW, isAscii) {
  const bullet = isAscii ? '*' : icons.ok;
  const prefixW = 3 + visibleLength(bullet);
  return wrapNote(text, Math.max(12, innerW - prefixW - 1), isAscii).map((part, i) =>
    clipLine(`${i === 0 ? `  ${colorFn(bullet)} ` : ' '.repeat(prefixW)}${theme.text(part)}`, innerW, isAscii)
  );
}

function sectionHeader(title, colorFn, innerW, isAscii) {
  return clipLine(` ${colorFn(c.bold(noteText(title, isAscii)))}`, innerW, isAscii);
}

function calloutLines(important, innerW, isAscii) {
  if (!important) return [];
  const width = Math.max(12, innerW - 5);
  // `wrapText` collapses newlines, so wrap each line alone; wrapped list rows hang under their text.
  const parts = important.split('\n').flatMap((line) => {
    const marker = line.match(/^(?:-|\d{1,2}[.)]) /)?.[0];
    if (!marker) return wrapNote(line, width, isAscii);
    return wrapNote(line.slice(marker.length), width - marker.length, isAscii)
      .map((part, i) => `${i === 0 ? marker : ' '.repeat(marker.length)}${part}`);
  });
  return [
    sectionHeader('! IMPORTANT', theme.warn, innerW, isAscii),
    ...parts.map((part) => clipLine(`  ${theme.warn(isAscii ? '|' : BOX.v)} ${theme.text(part)}`, innerW, isAscii)),
  ];
}

/** Items grouped by section, `Highlights` first, then in changelog order. */
function groupedLines(items, innerW, isAscii) {
  const groups = new Map();
  for (const item of items) {
    if (!groups.has(item.category)) groups.set(item.category, []);
    groups.get(item.category).push(item.text);
  }
  const out = [];
  for (const [category, texts] of groups) {
    if (out.length > 0) out.push('');
    const colorFn = categoryColor(category);
    out.push(sectionHeader(category, colorFn, innerW, isAscii));
    for (const text of texts) out.push(...bulletLines(text, colorFn, innerW, isAscii));
  }
  return out;
}

function buildOverviewLines(whatsNew, innerW, isAscii) {
  const out = calloutLines(whatsNew?.important, innerW, isAscii);
  const bullet = isAscii ? '*' : icons.ok;
  const textW = Math.max(12, innerW - 5 - visibleLength(bullet));
  for (const group of buildOverviewDigest(whatsNew?.items)) {
    if (out.length > 0) out.push('');
    const colorFn = categoryColor(group.title === 'NEW' ? 'added' : group.title.split(' ')[0]);
    out.push(sectionHeader(group.title, colorFn, innerW, isAscii));
    for (const text of group.items) {
      const parts = wrapNote(text, textW, isAscii);
      const line = parts.length > 1 ? `${wrapNote(text, textW - 3, isAscii)[0]}...` : parts[0];
      out.push(clipLine(`  ${colorFn(bullet)} ${theme.text(line)}`, innerW, isAscii));
    }
  }
  return out;
}

const userFacing = (items) => (items || []).filter((it) => it.category.toLowerCase() !== 'internal');

const noChangesLine = (innerW, isAscii) => clipLine(`  ${theme.muted('No user-facing changes.')}`, innerW, isAscii);

function buildReleaseLines(whatsNew, innerW, isAscii) {
  const out = calloutLines(whatsNew?.important, innerW, isAscii);
  const items = userFacing(whatsNew?.items);
  if (items.length > 0 && out.length > 0) out.push('');
  out.push(...groupedLines(items, innerW, isAscii));
  if (out.length === 0 && whatsNew?.items?.length > 0) out.push(noChangesLine(innerW, isAscii));
  return out;
}

// Wrapping the whole history costs tens of ms, and every scroll key lays it out twice.
const historyCache = new WeakMap();

/** Every release, with the row offset of each version header for `[` / `]` jumps. */
function buildHistoryLines(wm, innerW, isAscii) {
  const releases = wm?.whatsNew?.releases || [];
  // Sample every color used below: a custom theme can reload with new colors under the same id.
  const colors = ['accent', 'accent2', 'ok', 'warn', 'info', 'text', 'muted'].map((name) => theme[name]('x'));
  const key = [innerW, getIconMode(), wm?.lastSeenVersion, ...colors].join('|');
  const cached = historyCache.get(releases);
  if (cached?.key === key) return cached;
  const lines = [];
  const offsets = [];
  const sep = getUiGlyphs(isAscii).sep;
  for (const release of releases) {
    if (lines.length > 0) lines.push('');
    offsets.push(lines.length);
    const released = /^\d+\.\d+\.\d+/.test(release.version);
    const name = released ? `v${release.version}` : release.version;
    const isNew = released && wm.lastSeenVersion && compareSemver(release.version, wm.lastSeenVersion) > 0;
    const date = release.date ? ` ${sep} ${release.date}` : '';
    const mark = isNew ? `  ${theme.ok(`${isAscii ? '*' : icons.ok} new since your last version`)}` : '';
    lines.push(clipLine(` ${c.bold(theme.accent(`${name}${date}`))}${mark}`, innerW, isAscii));
    lines.push(...calloutLines(release.important, innerW, isAscii));
    const notes = groupedLines(userFacing(release.items), innerW, isAscii);
    if (notes.length === 0 && !release.important) notes.push(noChangesLine(innerW, isAscii));
    lines.push(...notes);
  }
  const built = { key, lines, offsets };
  historyCache.set(releases, built);
  return built;
}

function tabBar(active, innerW, isAscii) {
  const bar = (labels, gap) =>
    ' ' +
    labels
      .map((label, i) => (i === active ? c.bold(theme.accent(`[${i + 1} ${label}]`)) : theme.muted(` ${i + 1} ${label} `)))
      .join(gap);
  return fitVariant([bar(TABS, '  '), bar(TABS, ''), bar(TABS_SHORT, ' ')], innerW, isAscii);
}

function buildWelcomeFooterLine(mode, lrHint, udHint, innerW, isAscii) {
  // Each footer lists full, compact, and minimal variants; the first that fits unclipped wins (#437).
  const kEnter = theme.keyCap('Enter');
  const kEsc = theme.keyCap('Esc');
  const kQ = theme.keyCap('q');
  const kP = theme.keyCap('P');
  const kW = theme.keyCap('W');
  if (mode === 'whats-new') {
    const kUd = theme.keyCap(udHint);
    return fitVariant(
      [
        ` ${kEnter}/${kEsc}/${kQ} ${c.bold(theme.ok('Continue'))}  ${kP} ${theme.subtle('Open Preferences')}  ${kW} ${theme.accent('Advisor')}  ${kUd} ${theme.subtle('scroll')}`,
        ` ${kEnter}/${kEsc}/${kQ} ${c.bold(theme.ok('Continue'))}  ${kP} ${theme.subtle('Prefs')}  ${kW} ${theme.accent('Advisor')}  ${kUd} ${theme.subtle('scroll')}`,
        ` ${kEnter}/${kEsc}/${kQ} ${c.bold(theme.ok('Continue'))}  ${kP} ${theme.subtle('Prefs')}  ${kUd} ${theme.subtle('scroll')}`,
        ` ${kEnter} ${c.bold(theme.ok('Continue'))}  ${kP} ${theme.subtle('Prefs')}  ${kUd} ${theme.subtle('scroll')}`,
        ` ${kEnter} ${c.bold(theme.ok('Continue'))}  ${kP} ${theme.subtle('Prefs')}`,
      ],
      innerW,
      isAscii
    );
  }
  const kLr = theme.keyCap(lrHint);
  const primary = mode === 'first-run' ? 'Get Started' : 'Save';
  const primaryShort = mode === 'first-run' ? 'Start' : 'Save';
  const secondary = mode === 'first-run' ? 'Skip' : 'Close';
  return fitVariant(
    [
      ` ${kEnter} ${c.bold(theme.ok(primary))}  ${kEsc}/${kQ} ${theme.subtle(secondary)}  ${kLr} ${theme.subtle('change')}  ${kP} ${theme.subtle('Prefs')}  ${kW} ${theme.accent('Advisor')}`,
      ` ${kEnter} ${c.bold(theme.ok(primary))}  ${kEsc}/${kQ} ${theme.subtle(secondary)}  ${kLr} ${theme.subtle('change')}  ${kP} ${theme.subtle('Prefs')}`,
      ` ${kEnter} ${c.bold(theme.ok(primaryShort))}  ${kEsc}/${kQ} ${theme.subtle(secondary)}  ${kLr} ${theme.subtle('change')}  ${kP} ${theme.subtle('Prefs')}`,
      ` ${kEnter} ${c.bold(theme.ok(primaryShort))}  ${kEsc} ${theme.subtle(secondary)}  ${kLr} ${theme.subtle('change')}  ${kP} ${theme.subtle('Prefs')}`,
      ` ${kEnter} ${c.bold(theme.ok(primaryShort))}  ${kEsc} ${theme.subtle(secondary)}  ${kLr} ${theme.subtle('change')}`,
    ],
    innerW,
    isAscii
  );
}

/**
 * Pure renderer for the Welcome / What's New overlay card (`first-run`, `whats-new`, `manual`).
 * Zero I/O, zero mutation of `wm`, `NO_COLOR`-safe, ASCII-safe, and strictly bounded to `totalW x totalH`.
 */
export function buildWelcomeModal(wm, totalW, totalH, meta = null) {
  const safeW = Math.max(6, Math.floor(Number(totalW) || 80));
  const safeH = Math.max(3, Math.floor(Number(totalH) || 24));
  const cardMax = safeW >= 104 ? 96 : 82;
  const boxW = Math.min(safeW, Math.max(Math.min(58, safeW), Math.min(cardMax, safeW - 8)));
  const innerW = Math.max(4, boxW - 2);
  const maxBoxH = Math.min(safeH, Math.max(Math.min(8, safeH), safeH - 2));
  const maxInnerH = Math.max(1, maxBoxH - 2);

  const isAscii = getIconMode() === 'ascii';
  const g = getUiGlyphs(isAscii);
  const mode = wm?.mode === 'whats-new' || wm?.mode === 'manual' ? wm.mode : 'first-run';
  const version = normalizeVersionString(wm?.whatsNew?.version);
  const dateSuffix = wm?.whatsNew?.date ? ` (${sanitizeText(wm.whatsNew.date)})` : '';
  const showSetup = mode === 'first-run' || mode === 'manual';

  const lrHint = g.arrowsLR;
  const udHint = g.arrowsUD;
  const sep = ` ${g.sep} `;

  const tab = Math.max(0, Math.min(Number(wm?.tab) || 0, TABS.length - 1));
  const history = tab === FULL_TAB ? buildHistoryLines(wm, innerW, isAscii) : null;
  let notes = history
    ? history.lines
    : (tab === 1 ? buildReleaseLines : buildOverviewLines)(wm?.whatsNew, innerW, isAscii);
  if (notes.length === 0) {
    notes = [clipLine(`  ${theme.muted('No release highlights available for this version.')}`, innerW, isAscii)];
  }

  // Short viewports (60x18 leaves 11 inner rows) shed chrome before content, so the setup rows and
  // action footer always render (#437). Each optional row is taken only if a note row stays free.
  const setupRowCount = showSetup ? 3 : 0;
  let spare = maxInnerH - setupRowCount - 2; // action footer + one note row
  const take = (wanted, rows = 1) => {
    if (!wanted || spare < rows) return false;
    spare -= rows;
    return true;
  };
  const showTabs = take(true);
  const showLink = take(true);
  const showHeading = take(true);
  const showIntro = take(showSetup);
  const showMuteTip = take(mode === 'whats-new' && maxInnerH >= 10);
  const showNav = take(maxInnerH >= 14);
  const ruleCount = showSetup ? 2 : 1;
  const showRules = spare >= ruleCount + 3 && take(true, ruleCount);

  const content = [];

  if (showSetup) {
    if (showIntro) {
      const introVariants =
        mode === 'first-run'
          ? [
              'Quick setup (live preview - change anytime in [P] Prefs):',
              'Quick setup (live preview; change later in [P] Prefs):',
              'Quick setup (change later in [P] Prefs):',
              'Quick setup:',
            ]
          : [
              'Quick setup & release notes (Enter saves changes, Esc closes):',
              'Quick setup & release notes (Enter saves, Esc closes):',
              'Quick setup & release notes:',
              'Quick setup:',
            ];
      content.push(fitVariant(introVariants.map((t) => ` ${theme.subtle(t)}`), innerW, isAscii));
    }

    const setupRows = [
      {
        label: 'View Mode',
        value: wm?.draftViewMode === 'full' ? 'Full' : 'Simple (Recommended)',
      },
      {
        label: 'Color Theme',
        value: resolveThemeDisplayName(wm?.draftTheme),
      },
      {
        label: 'Icon & Border Set',
        value: formatIconChoiceLabel(wm?.draftIcons),
      },
    ];

    const selRow = Math.max(0, Math.min(wm?.selectedRow || 0, setupRows.length - 1));
    const labelW = Math.min(22, Math.max(12, Math.floor(innerW * 0.42)));

    for (let i = 0; i < setupRows.length; i++) {
      const row = setupRows[i];
      const isSel = i === selRow;
      const prefix = isSel ? theme.accent(` ${icons.pointer} `) : '   ';
      const lbl = isSel ? c.bold(theme.text(row.label)) : theme.text(row.label);
      const valText = isSel
        ? `${theme.accent('<')} ${c.bold(theme.ok(row.value))} ${theme.accent('>')}`
        : theme.accent2(row.value);
      const rawLine = prefix + padRight(clipLine(lbl, labelW - 1, isAscii), labelW) + valText;
      const clipped = clipLine(rawLine, innerW, isAscii);
      content.push(isSel ? paintSelectedRow(clipped, innerW) : clipped);
    }

    if (showRules) content.push(ruleLine(innerW));
  }

  if (showTabs) content.push(tabBar(tab, innerW, isAscii));

  const belowNotes = 1 + [showLink, showNav, showMuteTip, showRules].filter(Boolean).length;
  const availableForNotes = Math.max(1, maxInnerH - content.length - (showHeading ? 1 : 0) - belowNotes);
  const overflow = notes.length > availableForNotes;
  // On Full Changelog, allow scrolling until the oldest release header reaches the top.
  const maxScroll = overflow
    ? Math.max(notes.length - availableForNotes, history?.offsets.at(-1) ?? 0)
    : 0;
  if (meta && typeof meta === 'object') {
    meta.maxScroll = maxScroll;
    meta.releaseOffsets = history?.offsets ?? [];
  }
  const scrollOffset = Math.max(0, Math.min(wm?.scroll || 0, maxScroll));
  const visibleNotes = notes.slice(scrollOffset, scrollOffset + availableForNotes);

  if (showHeading) {
    const scrollTag = overflow ? ` (${scrollOffset + 1}-${scrollOffset + visibleNotes.length}/${notes.length})` : '';
    const heading = history ? ' Release History' : ` What's New in v${version}${dateSuffix}`;
    content.push(clipLine(c.bold(theme.accent2(heading + scrollTag)), innerW, isAscii));
  }

  content.push(...visibleNotes);
  // Keep the footer still while the last page is short.
  if (overflow) content.push(...Array(availableForNotes - visibleNotes.length).fill(''));

  if (showRules) content.push(ruleLine(innerW));

  const shortUrl = CHANGELOG_URL.replace('https://', '');
  const repo = shortUrl.split('/blob/')[0];
  const hint = (cap, label) => `${theme.keyCap(cap)} ${theme.subtle(label)}`;
  const navHints = [
    hint('Tab', 'Tabs'),
    // whats-new already lists scroll in its action footer
    ...(overflow && showSetup ? [hint(udHint, 'scroll')] : []),
    ...(history ? [`${theme.accent('[ ]')} ${theme.subtle('release')}`] : []),
  ];
  if (showLink && showNav) {
    content.push(
      fitVariant(
        [`Full changelog: ${shortUrl}`, shortUrl, repo].map((t) => ` ${theme.muted(t)}`),
        innerW,
        isAscii
      )
    );
    content.push(
      fitVariant(
        [
          ` ${[...navHints, hint('1-3', 'Jump'), hint('O', 'Open on GitHub')].join('  ')}`,
          ` ${[...navHints, hint('O', 'GitHub')].join('  ')}`,
        ],
        innerW,
        isAscii
      )
    );
  } else if (showLink) {
    content.push(
      fitVariant(
        [
          ` ${[...navHints, hint('O', repo)].join('  ')}`,
          ` ${[...navHints, hint('O', repo)].join(' ')}`,
          ` ${[...navHints, hint('O', 'GitHub changelog')].join('  ')}`,
          ` ${[...navHints, hint('O', 'GitHub')].join(' ')}`,
        ],
        innerW,
        isAscii
      )
    );
  }

  if (showMuteTip) {
    content.push(
      fitVariant(
        [
          "Tip: mute upgrade cards anytime in [P] Prefs -> Show What's New",
          "Tip: mute these cards in [P] Prefs -> Show What's New",
          "Tip: mute in [P] Prefs -> Show What's New",
        ].map((t) => ` ${theme.muted(t)}`),
        innerW,
        isAscii
      )
    );
  }

  const footerLine = buildWelcomeFooterLine(mode, lrHint, udHint, innerW, isAscii);
  // The footer is the last row to go: when the body is too short, notes rows drop first.
  if (content.length >= maxInnerH) content.length = Math.max(0, maxInnerH - 1);
  content.push(footerLine);

  const clippedContent = content.slice(0, maxInnerH);
  let titleText;
  let rightTitleVariants;
  if (mode === 'first-run') {
    titleText = `Welcome to Harness Manager v${version}`;
    rightTitleVariants = ['First-Run Setup', 'First Run', 'Setup'];
  } else if (mode === 'whats-new') {
    titleText = `What's New in Harness Manager v${version}`;
    rightTitleVariants = [
      wm?.whatsNew?.date ? `v${version}${sep}${wm.whatsNew.date}` : `v${version}`,
      ...(wm?.whatsNew?.date ? [sanitizeText(wm.whatsNew.date)] : []),
    ];
  } else {
    titleText = `Welcome & What's New${sep}v${version}`;
    rightTitleVariants = ['Quick Setup', 'Setup'];
  }

  // Keep title labels bounded so renderBox does not inject non-ASCII ellipsis in ascii mode
  const maxTitleW = Math.max(12, innerW - 4);
  const safeTitle = clipLine(titleText, maxTitleW, isAscii);
  const remainingForRight = innerW - visibleLength(safeTitle) - 8;
  // A right title that does not fit whole is dropped, never ellipsized (#437).
  const safeRight = rightTitleVariants.find((t) => visibleLength(t) <= remainingForRight) || '';

  return renderBox({
    title: c.bold(theme.accent(safeTitle)),
    rightTitle: safeRight ? theme.muted(safeRight) : '',
    width: boxW,
    height: Math.min(maxBoxH, clippedContent.length + 2),
    content: clippedContent,
    focused: true,
    ...(overflow
      ? { scrollbar: { offset: scrollOffset, visible: availableForNotes, total: maxScroll + availableForNotes } }
      : {}),
  });
}

function cycleChoice(choices, current, dir) {
  if (!Array.isArray(choices) || choices.length === 0) return current;
  const idx = choices.indexOf(current);
  const start = idx >= 0 ? idx : 0;
  return choices[(start + dir + choices.length) % choices.length];
}

function isEscapeKey(key, str) {
  return key?.name === 'escape' || str === '\x1b';
}

function isSpaceKey(key, str) {
  return key?.name === 'space' || str === ' ';
}

/**
 * Keyboard handler for the Welcome / What's New card across all 3 modes.
 *
 * @param {ReturnType<typeof createWelcomeModalState>} wm
 * @param {string | undefined} str
 * @param {import('node:readline').Key | undefined} key
 * @param {{
 *   onPreviewTheme?: (themeId: string) => void,
 *   onPreviewIcons?: (iconMode: string) => void,
 *   onComplete?: (patch: Record<string, unknown>) => void,
 *   onSkip?: () => void,
 *   onOpenPrefs?: () => void,
 *   onOpenAdvisor?: (patch?: Record<string, unknown>) => void,
 *   onOpenChangelog?: () => void,
 *   onQuit?: () => void,
 * }} [callbacks]
 * @param {{ maxScroll?: number, releaseOffsets?: number[] }} [opts] Layout of the last render.
 * @returns {boolean}
 */
export function handleWelcomeModalKey(wm, str, key, callbacks = {}, opts = {}) {
  if (!wm) return false;
  const maxScroll =
    typeof opts?.maxScroll === 'number' && Number.isFinite(opts.maxScroll)
      ? Math.max(0, Math.floor(opts.maxScroll))
      : null;

  if ((key?.ctrl && key?.name === 'c') || str === '\x03') {
    callbacks?.onQuit?.();
    return true;
  }

  if (str === 'P' || str === ',') {
    callbacks?.onOpenPrefs?.();
    return true;
  }

  if (str === 'w' || str === 'W') {
    const patch = {};
    if (wm.mode !== 'whats-new') {
      const changed = wm.changedFields instanceof Set ? wm.changedFields : new Set();
      if (changed.has('viewMode')) patch.viewMode = wm.draftViewMode;
      if (changed.has('theme')) patch.theme = wm.draftTheme;
      if (changed.has('icons')) patch.icons = wm.draftIcons;
    }
    callbacks?.onOpenAdvisor?.(patch);
    return true;
  }

  if (isEscapeKey(key, str) || str === 'q' || str === 'Q') {
    if (wm.mode !== 'whats-new') {
      if (wm.draftTheme !== wm.originalTheme) {
        callbacks?.onPreviewTheme?.(wm.originalTheme);
      }
      if (wm.draftIcons !== wm.originalIcons) {
        callbacks?.onPreviewIcons?.(wm.originalIcons);
      }
    }
    callbacks?.onSkip?.();
    return true;
  }

  if (isEnterKey(key, str)) {
    if (wm.mode === 'whats-new') {
      callbacks?.onComplete?.({});
    } else {
      const changed = wm.changedFields instanceof Set ? wm.changedFields : new Set();
      const patch = {};
      if (changed.has('viewMode')) patch.viewMode = wm.draftViewMode;
      if (changed.has('theme')) patch.theme = wm.draftTheme;
      if (changed.has('icons')) patch.icons = wm.draftIcons;
      callbacks?.onComplete?.(patch);
    }
    return true;
  }

  if (str === 'o' || str === 'O' || str === 'g') {
    callbacks?.onOpenChangelog?.();
    return true;
  }

  const isTab = key?.name === 'tab' || str === '\t';
  const arrowTab =
    wm.mode !== 'whats-new' ? 0 : isRightKey(key) || str === 'l' ? 1 : isLeftKey(key) || str === 'h' ? -1 : 0;
  const tabStep = isTab ? (key?.shift ? -1 : 1) : arrowTab;
  const digit = ['1', '2', '3'].indexOf(str ?? '');
  if (tabStep !== 0 || digit >= 0) {
    wm.tab = digit >= 0 ? digit : ((wm.tab || 0) + tabStep + TABS.length) % TABS.length;
    wm.scroll = 0;
    return true;
  }

  if (wm.tab === FULL_TAB && (str === '[' || str === ']')) {
    const offsets = opts?.releaseOffsets || [];
    const at = wm.scroll || 0;
    const target = str === ']' ? offsets.find((o) => o > at) : offsets.findLast((o) => o < at);
    if (target !== undefined) scrollWelcomeModal(wm, target - at, maxScroll);
    return true;
  }

  if (key?.name === 'pageup' || str === '[') {
    scrollWelcomeModal(wm, -4, maxScroll);
    return true;
  }
  if (key?.name === 'pagedown' || str === ']') {
    scrollWelcomeModal(wm, 4, maxScroll);
    return true;
  }
  if (key?.name === 'home') {
    wm.scroll = 0;
    return true;
  }
  if (key?.name === 'end') {
    wm.scroll = maxScroll !== null ? maxScroll : estimateMaxScroll(wm);
    return true;
  }

  if (wm.mode === 'whats-new') {
    if (isUpKey(key) || str === 'k') {
      scrollWelcomeModal(wm, -1, maxScroll);
      return true;
    }
    if (isDownKey(key) || str === 'j') {
      scrollWelcomeModal(wm, 1, maxScroll);
      return true;
    }
    return true;
  }

  // Interactive setup navigation for 'first-run' and 'manual' modes: the arrows walk the
  // setup rows, then scroll the notes below the last row.
  if (isUpKey(key) || str === 'k') {
    if (wm.scroll > 0) scrollWelcomeModal(wm, -1, maxScroll);
    else wm.selectedRow = Math.max(0, (wm.selectedRow || 0) - 1);
    return true;
  }
  if (isDownKey(key) || str === 'j') {
    if ((wm.selectedRow || 0) >= 2) scrollWelcomeModal(wm, 1, maxScroll);
    else wm.selectedRow = (wm.selectedRow || 0) + 1;
    return true;
  }

  const moveDir =
    isRightKey(key) || str === 'l' || isSpaceKey(key, str)
      ? 1
      : isLeftKey(key) || str === 'h'
        ? -1
        : 0;

  if (moveDir !== 0) {
    if (!(wm.changedFields instanceof Set)) wm.changedFields = new Set();
    const sel = Math.max(0, Math.min(wm.selectedRow || 0, 2));
    if (sel === 0) {
      wm.draftViewMode = cycleChoice(VIEW_MODE_CHOICES, wm.draftViewMode, moveDir);
      wm.changedFields.add('viewMode');
    } else if (sel === 1) {
      const allThemes = listThemes();
      const themeIds = Array.isArray(allThemes) && allThemes.length > 0 ? allThemes.map((t) => t.id) : [DEFAULT_CONFIG.theme];
      wm.draftTheme = cycleChoice(themeIds, wm.draftTheme, moveDir);
      wm.changedFields.add('theme');
      callbacks?.onPreviewTheme?.(wm.draftTheme);
    } else if (sel === 2) {
      wm.draftIcons = cycleChoice(ICON_CHOICES, wm.draftIcons, moveDir);
      wm.changedFields.add('icons');
      callbacks?.onPreviewIcons?.(wm.draftIcons);
    }
    return true;
  }

  return true;
}
