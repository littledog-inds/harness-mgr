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
  renderBox,
  sanitizeText,
  getTheme,
  listThemes,
} from '../ansi.js';
import { isEnterKey, isUpKey, isDownKey, isLeftKey, isRightKey } from './input.js';

const MAX_CHANGELOG_BYTES = 256 * 1024;
const MAX_CHANGELOG_ITEMS = 24;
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

function stripInlineMarkdown(raw) {
  let text = String(raw ?? '');
  // Convert markdown links [label](url) -> label (linear negated character classes)
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  // Strip inline code backticks and bold/strong emphasis markers without nested quantifiers
  text = text.replaceAll('`', '').replaceAll('**', '').replaceAll('__', '');
  // Strip single-asterisk italics *text* -> text
  text = text.replace(/\*([^*\n]+)\*/g, '$1');
  return sanitizeText(text).replace(/\s+/g, ' ').trim();
}

/**
 * Pure parser for Keep a Changelog formatted markdown.
 * Priority: exact `## [<targetVersion>]` -> non-empty `## [Unreleased]` -> first non-empty `## [x.y.z]`.
 * Never throws; returns `{ version, date, items }` with sanitized plain-text entries.
 */
export function parseChangelogForVersion(markdownText, targetVersion) {
  const version = normalizeVersionString(targetVersion);
  if (typeof markdownText !== 'string' || !markdownText.trim()) {
    return { version, date: null, items: [] };
  }

  const sections = [];
  let currentSection = null;
  let currentCategory = 'Highlights';

  const lines = markdownText.split(/\r?\n/);
  for (const rawLine of lines) {
    const h2 = rawLine.match(/^##\s+\[?([^\]\s]+)\]?(?:\s*[-–—]\s*(\d{4}-\d{2}-\d{2}))?/);
    if (h2) {
      const tag = sanitizeText(h2[1]).trim();
      const key = tag.replace(/^v/i, '').toLowerCase();
      currentSection = {
        tag,
        key,
        date: h2[2] || null,
        items: [],
      };
      sections.push(currentSection);
      currentCategory = 'Highlights';
      continue;
    }

    if (!currentSection) continue;

    const h3 = rawLine.match(/^###\s+(.+)$/);
    if (h3) {
      const cat = stripInlineMarkdown(h3[1]);
      currentCategory = cat || 'Highlights';
      continue;
    }

    const bullet = rawLine.match(/^\s*[-*]\s+(.+)$/);
    if (bullet) {
      if (currentSection.items.length < MAX_CHANGELOG_ITEMS) {
        currentSection.items.push({
          category: currentCategory,
          rawText: bullet[1].trim(),
        });
      }
      continue;
    }

    // Continuation line for a wrapped bullet
    if (/^\s{2,}\S/.test(rawLine) && !/^\s*#/.test(rawLine) && currentSection.items.length > 0) {
      const prev = currentSection.items[currentSection.items.length - 1];
      prev.rawText = `${prev.rawText} ${rawLine.trim()}`;
    }
  }

  const normalizedSections = sections.map((sec) => ({
    tag: sec.tag,
    key: sec.key,
    date: sec.date,
    items: sec.items
      .map((it) => ({
        category: it.category,
        text: stripInlineMarkdown(it.rawText),
      }))
      .filter((it) => it.text.length > 0),
  }));

  const targetKey = version.toLowerCase();
  const exact = normalizedSections.find((s) => s.key === targetKey && s.items.length > 0);
  const unreleased = normalizedSections.find((s) => s.key === 'unreleased' && s.items.length > 0);
  const firstRelease = normalizedSections.find((s) => /^\d+\.\d+\.\d+/.test(s.key) && s.items.length > 0);
  const firstNonEmpty = normalizedSections.find((s) => s.items.length > 0);
  const chosen = exact || unreleased || firstRelease || firstNonEmpty || null;

  return {
    version,
    date: chosen?.date ?? null,
    items: chosen ? chosen.items.slice(0, MAX_CHANGELOG_ITEMS) : [],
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
 * Load release highlights offline from the bundled `CHANGELOG.md` (capped at 256 KB).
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
      const parsed = parseChangelogForVersion(raw, version);
      if (parsed.items.length > 0) {
        return parsed;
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

  const normalizedItems = Array.isArray(whatsNew?.items)
    ? whatsNew.items
        .map((it) => ({
          category: sanitizeText(it?.category || 'Highlights'),
          text: sanitizeText(it?.text || ''),
        }))
        .filter((it) => it.text.length > 0)
    : [];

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
    whatsNew: {
      version: normalizeVersionString(whatsNew?.version),
      date: whatsNew?.date ? sanitizeText(whatsNew.date) : null,
      items: normalizedItems,
    },
    scroll: 0,
  };
}

function estimateMaxScroll(wm) {
  const count = Array.isArray(wm?.whatsNew?.items) ? wm.whatsNew.items.length : 0;
  return Math.max(0, count * 6);
}

/**
 * Clamp and adjust vertical scroll offset for the What's New highlight list (used by wheel/key handlers).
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

function buildHighlightLines(whatsNew, innerW, isAscii) {
  const items = Array.isArray(whatsNew?.items) ? whatsNew.items : [];
  if (items.length === 0) {
    return [clipLine(`  ${theme.muted('No release highlights available for this version.')}`, innerW, isAscii)];
  }

  const bulletChar = isAscii ? '*' : icons.ok;
  const out = [];
  for (const item of items) {
    const cat = sanitizeText(item.category || 'Highlights');
    const tagPlain = `[${cat}]`;
    const colorFn = categoryColor(cat);
    const prefixW = 2 + visibleLength(bulletChar) + 1 + tagPlain.length + 1;
    const textW = Math.max(12, innerW - prefixW - 1);
    const wrapped = wrapText(item.text, textW);

    for (let i = 0; i < wrapped.length; i++) {
      if (i === 0) {
        const line = `  ${colorFn(bulletChar)} ${colorFn(c.bold(tagPlain))} ${theme.text(wrapped[i])}`;
        out.push(clipLine(line, innerW, isAscii));
      } else {
        const indent = ' '.repeat(Math.min(prefixW, Math.max(4, innerW - 12)));
        out.push(clipLine(`${indent}${theme.text(wrapped[i])}`, innerW, isAscii));
      }
    }
  }
  return out;
}

/**
 * Pure renderer for the Welcome / What's New overlay card (`first-run`, `whats-new`, `manual`).
 * Zero I/O, zero mutation of `wm`, `NO_COLOR`-safe, ASCII-safe, and strictly bounded to `totalW x totalH`.
 */
export function buildWelcomeModal(wm, totalW, totalH, meta = null) {
  const safeW = Math.max(6, Math.floor(Number(totalW) || 80));
  const safeH = Math.max(3, Math.floor(Number(totalH) || 24));
  const boxW = Math.min(safeW, Math.max(Math.min(58, safeW), Math.min(82, safeW - 8)));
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

  // Short viewports (60x18 leaves 11 inner rows; smaller bodies leave fewer) shed chrome before
  // content: both rules go first, then the intro line, so the action/hint footer always renders (#437).
  const setupRowCount = showSetup ? 3 : 0;
  const showRules = maxInnerH >= setupRowCount + (showSetup ? 6 : 4);
  const showIntro = showSetup && maxInnerH >= setupRowCount + 4;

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

  // Reserve footer lines so What's New list fills remaining height cleanly
  const showMuteTip = mode === 'whats-new' && maxInnerH >= 10;
  const footerLinesCount = 1 + (showRules ? 1 : 0) + (showMuteTip ? 1 : 0); // rule + [mute tip] + action bar
  const highlightsHeaderLines = 1;
  const availableForNotes = Math.max(1, maxInnerH - content.length - highlightsHeaderLines - footerLinesCount);

  const wrappedNotes = buildHighlightLines(wm?.whatsNew, innerW, isAscii);
  const maxScroll = Math.max(0, wrappedNotes.length - availableForNotes);
  if (meta && typeof meta === 'object') {
    meta.maxScroll = maxScroll;
  }
  const scrollOffset = Math.max(0, Math.min(wm?.scroll || 0, maxScroll));
  const visibleNotes = wrappedNotes.slice(scrollOffset, scrollOffset + availableForNotes);

  const scrollTag =
    wrappedNotes.length > availableForNotes
      ? ` (${scrollOffset + 1}-${scrollOffset + visibleNotes.length}/${wrappedNotes.length})`
      : '';
  const notesHeading = ` What's New in v${version}${dateSuffix}${scrollTag}`;
  content.push(clipLine(c.bold(theme.accent2(notesHeading)), innerW, isAscii));

  for (const noteLine of visibleNotes) {
    content.push(clipLine(noteLine, innerW, isAscii));
  }

  if (showRules) content.push(ruleLine(innerW));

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

  // Each footer lists a full, a compact, and a minimal variant; the first that fits unclipped wins (#437).
  const kEnter = theme.keyCap('Enter');
  const kEsc = theme.keyCap('Esc');
  const kQ = theme.keyCap('q');
  const kP = theme.keyCap('P');
  let footerVariants;
  if (mode === 'whats-new') {
    const kUd = theme.keyCap(udHint);
    footerVariants = [
      ` ${kEnter}/${kEsc}/${kQ} ${c.bold(theme.ok('Continue'))}  ${kP} ${theme.subtle('Open Preferences')}  ${kUd} ${theme.subtle('scroll')}`,
      ` ${kEnter}/${kEsc}/${kQ} ${c.bold(theme.ok('Continue'))}  ${kP} ${theme.subtle('Prefs')}  ${kUd} ${theme.subtle('scroll')}`,
      ` ${kEnter} ${c.bold(theme.ok('Continue'))}  ${kP} ${theme.subtle('Prefs')}  ${kUd} ${theme.subtle('scroll')}`,
      ` ${kEnter} ${c.bold(theme.ok('Continue'))}  ${kP} ${theme.subtle('Prefs')}`,
    ];
  } else {
    const kLr = theme.keyCap(lrHint);
    const primary = mode === 'first-run' ? 'Get Started' : 'Save';
    const primaryShort = mode === 'first-run' ? 'Start' : 'Save';
    const secondary = mode === 'first-run' ? 'Skip' : 'Close';
    footerVariants = [
      ` ${kEnter} ${c.bold(theme.ok(primary))}  ${kEsc}/${kQ} ${theme.subtle(secondary)}  ${kLr} ${theme.subtle('change')}  ${kP} ${theme.subtle('Prefs')}`,
      ` ${kEnter} ${c.bold(theme.ok(primaryShort))}  ${kEsc}/${kQ} ${theme.subtle(secondary)}  ${kLr} ${theme.subtle('change')}  ${kP} ${theme.subtle('Prefs')}`,
      ` ${kEnter} ${c.bold(theme.ok(primaryShort))}  ${kEsc} ${theme.subtle(secondary)}  ${kLr} ${theme.subtle('change')}  ${kP} ${theme.subtle('Prefs')}`,
      ` ${kEnter} ${c.bold(theme.ok(primaryShort))}  ${kEsc} ${theme.subtle(secondary)}  ${kLr} ${theme.subtle('change')}`,
    ];
  }
  const footerLine = fitVariant(footerVariants, innerW, isAscii);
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
    ...(wrappedNotes.length > availableForNotes
      ? { scrollbar: { offset: scrollOffset, visible: availableForNotes, total: wrappedNotes.length } }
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
 *   onQuit?: () => void,
 * }} [callbacks]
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

  // Interactive setup navigation for 'first-run' and 'manual' modes
  if (isUpKey(key) || str === 'k') {
    wm.selectedRow = Math.max(0, (wm.selectedRow || 0) - 1);
    return true;
  }
  if (isDownKey(key) || str === 'j') {
    wm.selectedRow = Math.min(2, (wm.selectedRow || 0) + 1);
    return true;
  }
  if (key?.name === 'tab' || str === '\t') {
    wm.selectedRow = ((wm.selectedRow || 0) + 1) % 3;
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
