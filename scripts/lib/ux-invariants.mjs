// Deterministic TUI UX budget & invariant checks (#755).
// Evaluates captured plain-text frames for footer clutter, primary Enter-menu row count,
// unreachable digit shortcuts ([10]+, 1-10+), duplicate header/footer chrome, dead-end
// actionability, focus/scroll restoration, clipping/torn boxes, and redaction/NO_COLOR leaks.
// Zero runtime dependencies (Node >= 20, ESM).

import { analyzeScreenGeometry } from '../../src/remote/geometry.js';
import { visibleLength } from '../../src/text.js';
import { redactSmokeText } from './smoke-remote-core.mjs';

// One cell, distinct from literal periods in versions, paths and sentences.
export const ASCII_CUT = '\u2024';
export const ASCII_PATH_CUT = '\u02d9';

export function restoreAsciiCuts(text, replacement = '.') {
  return text.replaceAll(ASCII_CUT, replacement).replaceAll(ASCII_PATH_CUT, replacement);
}

export const UX_BUDGETS = Object.freeze({
  maxMainFooterItems: 5,
  maxModalFooterItems: 6,
  maxPrimaryMenuRows: 4, // <= 3 primary actions + 1 `More options` entry
  maxUnreachableDigits: 0,
  maxDuplicateChrome: 0,
  maxDuplicateNotices: 0,
  maxDeadEnds: 0,
  maxClipping: 0,
  maxRedactionLeaks: 0,
});

const ANSI_RE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;
const MASKED_HOME_RE = /(?:(?:\b[A-Za-z]:|\/mnt\/[a-z])?[\\/]+Users[\\/]+|\/home\/)\*+/g;
const BOX_RULE_RE = /^[\s│|]*[─━═-]{4,}[\s│|]*$/;
const BOX_BORDER_RE = /^[\s╭╮╰╯┌┐└┘┏┓┗┛╔╗╚╝─━═│┃║+\-|]+$/;
const NOTICE_BAR_RE = /^\s*(?:[^\s]{1,3}\s+)?(?:ERROR|NOTE):/;
// Include the Nerd Font pointer (nf-oct-chevron_right) from src/ansi.js.
const ACTION_ROW_RE = /(?:^|[│|])\s*(?:[❯▸>*•\uf460]\s*)?\[(\d{1,3})\]\s+\S/;
const MORE_OPTIONS_RE = /\bMore options\b/i;
// Unreachable single-key digit labels: `[0]` or `[10]`..`[999]` followed by an action label,
// or shortcut ranges ending above 9 such as `1-10`.
const UNREACHABLE_BRACKET_DIGIT_RE = /(?:^|[\s│|>❯▸*])\[(0|[1-9]\d+)\]\s+[A-Za-z]/g;
const UNREACHABLE_RANGE_RE = /(?:^|[\s[│|])1-([1-9]\d+)(?!\s*\/)(?=\s|\]|$)/g;

// Visible affordances proving a screen/modal is actionable and not a dead end.
const ACTIONABLE_AFFORDANCE_RE =
  /\b(?:Esc|Enter|Back|Cancel|Close|Dismiss|Quit|Install|Discover|Fix|Ask|Retry|Refresh|Update|Preview|Open|Delete|Remove|Restore|Apply|Continue|Skip|Run|Select|Confirm|Help|Settings|Filter|Commands|More options)\b|\[(?:Esc|Enter|q|\?|:|\/|1-\d)\]/i;

const NAMED_KEYS = new Set([
  'enter', 'esc', 'tab', 'space', 'backspace', 'bksp', 'pgup', 'pgdn', 'pgup/dn', 'pgup/pgdn',
  'up', 'down', 'left', 'right', 'home', 'end', 'del', 'shift',
]);
const GLYPH_KEYS = new Set(['↑', '↓', '←', '→', '↑↓', '←→', '↑/↓', '←/→', '^v', '<>', '^/v', '<->', '<-', '->']);
const PUNCT_KEYS = new Set(['[/]', '[ ]', '?', '!', ':', ',', '[/]', '[', ']']);
const MODIFIER_KEY_RE = /^(?:ctrl|alt|cmd|shift)\+[a-z0-9?!/,-]+$/i;
const DIGIT_RANGE_RE = /^[1-9](?:-[1-9])?$/;
const VISIBLE_KEYCAP_HINT_RE =
  /\[(?:Enter|Esc|Tab|Space|PgUp|PgDn|Backspace|Bksp|Ctrl\+[A-Za-z]|1-\d|\^v|<>|\[\/\]|[A-Za-z?!:/,])\]|\b(?:Enter|Esc|Backspace|Bksp|Ctrl\+[A-Za-z])\b|↑↓|←→/;
const segmenter = new Intl.Segmenter();

/** Strip ANSI escape codes and normalize line endings. */
export function stripPlain(text) {
  return String(text ?? '')
    .replace(ANSI_RE, '')
    .replace(/\r\n?/g, '\n');
}

function splitLines(plainText) {
  const lines = stripPlain(plainText).split('\n');
  while (lines.length > 0 && lines.at(-1) === '') lines.pop();
  return lines;
}

function stripBrackets(tok) {
  if (/^\[\[[^\]]+\]\]$/.test(tok)) return tok.slice(1, -1);
  if (/^\[[^\]]+\]$/.test(tok)) return tok.slice(1, -1);
  return tok;
}

function isSingleKeyPart(part, allowSingle, strongBound) {
  if (!part) return false;
  const low = part.toLowerCase();
  if (NAMED_KEYS.has(low) || GLYPH_KEYS.has(part) || PUNCT_KEYS.has(part) || MODIFIER_KEY_RE.test(part)) return true;
  if (DIGIT_RANGE_RE.test(part)) {
    return part.includes('-') || allowSingle || strongBound;
  }
  if (/^[A-Za-z?!:,<>]$/.test(part)) {
    return allowSingle || strongBound;
  }
  return false;
}

function isStandaloneKeyToken(tok, idx, tokens) {
  const txt = tok.text;
  if (!txt || txt === '/') return false;
  const isBracketed = /^\[[^\]]+\]$/.test(txt) || /^\[\[[^\]]+\]\]$/.test(txt);
  const strongBound = isBracketed || tok.spaceBefore >= 2 || idx === 0 || tok.spaceAfter >= 2;
  const hasAdjacentSlash =
    (idx > 0 && tokens[idx - 1].text === '/') || (idx + 1 < tokens.length && tokens[idx + 1].text === '/');
  if (isBracketed) {
    const inner = stripBrackets(txt);
    if (inner === '/' || inner === '[/]') return true;
    if (!inner.includes('/')) return isSingleKeyPart(inner, true, true);
  }
  const core = isBracketed ? stripBrackets(txt) : txt;
  if (core.includes('/') && core !== '[/]') {
    if (/^\[[^\]]+\](?:\/\[[^\]]+\])+$/.test(txt)) {
      return txt.split('/').every((p) => isSingleKeyPart(stripBrackets(p), true, true));
    }
    const parts = core.split('/');
    if (parts.length >= 2 && parts.length <= 4) {
      const low = core.toLowerCase();
      if (NAMED_KEYS.has(low) || GLYPH_KEYS.has(core)) return true;
      return parts.every((p) => isSingleKeyPart(stripBrackets(p), strongBound || hasAdjacentSlash, strongBound));
    }
  }
  return isSingleKeyPart(core, hasAdjacentSlash && strongBound, strongBound);
}

function normalizeParsedKey(rawKey, preserveSingleCase = false) {
  return rawKey
    .split(/\s*\/\s*/)
    .map((p) => {
      const stripped = stripBrackets(p.trim());
      return preserveSingleCase && /^[A-Za-z]$/.test(stripped) ? stripped : stripped.toLowerCase();
    })
    .join(' / ');
}

/**
 * Return true if `text` displays recognizable keycap hints (used to catch 0-item parser blindness).
 * @param {string} text
 */
export function hasVisibleKeycaps(text) {
  const clean = stripPlain(text);
  return VISIBLE_KEYCAP_HINT_RE.test(clean);
}

/**
 * Extract normalized `(key, label)` hint pairs from a single footer or header line.
 * Handles both Unicode color-mode keycaps (` Enter  actions`) and ASCII (`[Enter] actions`).
 * @param {string} rawLine
 */
export function extractHintPairs(rawLine) {
  const line = stripPlain(rawLine).trim();
  if (!line || NOTICE_BAR_RE.test(line)) return [];
  // Strip outer box borders if parsing a modal footer row.
  const inner = line.replace(/^[│┃║|]\s*/, '').replace(/\s*[│┃║|]$/, '').trim();
  if (!inner) return [];
  // Drop leading status badges (`[FOLLOW]`, `[PAUSED]`), trailing status (`  · ...`), and scroll counters (`1-9/47`).
  const cleanInner = inner.replace(/^\[(?:FOLLOW|PAUSED)\]\s*/i, '');
  const beforeStatus = cleanInner
    .split(/\s{2,}[·|]\s+/)[0]
    .replace(/\s+\d+-\d+\/\d+\s*$/, '')
    .trim();
  if (!beforeStatus) return [];

  const tokens = [];
  for (const m of beforeStatus.matchAll(/\S+/g)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    let sb = 0;
    while (start - 1 - sb >= 0 && beforeStatus[start - 1 - sb] === ' ') sb++;
    let sa = 0;
    while (end + sa < beforeStatus.length && beforeStatus[end + sa] === ' ') sa++;
    tokens.push({
      text: m[0],
      spaceBefore: start === 0 ? Infinity : sb,
      spaceAfter: end === beforeStatus.length ? Infinity : sa,
    });
  }

  const keyFlags = tokens.map((tok, i) => isStandaloneKeyToken(tok, i, tokens));
  for (let i = 2; i < tokens.length; i++) {
    if (!keyFlags[i] && tokens[i - 1].text === '/' && keyFlags[i - 2] && isSingleKeyPart(tokens[i].text, true, true)) {
      keyFlags[i] = true;
    }
  }
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].text !== '/') continue;
    const prevKey = i > 0 && keyFlags[i - 1];
    const nextKey = i + 1 < tokens.length && keyFlags[i + 1];
    if (!prevKey && !nextKey && (tokens[i].spaceBefore >= 2 || i === 0)) {
      keyFlags[i] = true;
    }
  }

  const pairs = [];
  let i = 0;
  while (i < tokens.length) {
    if (/^[❯▸>*•]$/.test(tokens[i].text) && i + 1 < tokens.length && keyFlags[i + 1]) {
      i++;
      continue;
    }
    if (!keyFlags[i]) {
      i++;
      continue;
    }
    const keyParts = [tokens[i].text];
    i++;
    while (i + 1 < tokens.length && tokens[i].text === '/' && keyFlags[i + 1]) {
      keyParts.push('/', tokens[i + 1].text);
      i += 2;
    }
    const labelParts = [];
    while (i < tokens.length && !keyFlags[i]) {
      if (tokens[i].text === '/' && i + 1 < tokens.length && keyFlags[i + 1] && labelParts.length === 0) break;
      labelParts.push(tokens[i].text);
      i++;
    }
    const rawKey = keyParts.join(' ');
    const label = labelParts.join(' ').trim();
    pairs.push({
      key: normalizeParsedKey(rawKey),
      caseKey: normalizeParsedKey(rawKey, true),
      label: label.toLowerCase(),
      raw: label ? `${rawKey} ${label}` : rawKey,
    });
  }
  return pairs;
}

function sliceLineCols(line, startCol0, endCol0) {
  let col = 0;
  let out = '';
  for (const { segment } of segmenter.segment(line)) {
    const w = visibleLength(segment);
    if (w === 0) continue;
    if (col >= endCol0) break;
    if (col >= startCol0) out += segment;
    col += w;
  }
  return out;
}

function pickForegroundModalBox(geom) {
  const candidates = (geom?.boxes || []).filter((b) => b.h >= 4 && b.w >= 16);
  const closed = candidates.filter((b) => b.closed);
  const pool = closed.length > 0 ? closed : candidates;
  if (pool.length === 0) return null;
  if (pool.length === 1) return pool[0];
  // Prefer a box strictly enclosed inside another box (a centered modal inside an outer frame).
  const enclosed = pool.filter((b) =>
    pool.some((outer) => outer !== b && b.x > outer.x && b.y > outer.y && b.x + b.w <= outer.x + outer.w && b.y + b.h <= outer.y + outer.h)
  );
  if (enclosed.length > 0) {
    return enclosed.sort((a, b) => a.w * a.h - b.w * b.h)[0];
  }
  // Next prefer a box below the main top-of-body panes (y > 3), then horizontally inset (x > 1).
  const belowTop = pool.filter((b) => b.y > 3);
  if (belowTop.length > 0) return belowTop.sort((a, b) => a.w * a.h - b.w * b.h)[0];
  const inset = pool.filter((b) => b.x > 1);
  if (inset.length > 0) return inset.sort((a, b) => a.w * a.h - b.w * b.h)[0];
  return pool[0];
}

/**
 * Locate the effective footer line for either a main tab screen or a modal overlay.
 * @param {string[]} lines
 * @param {boolean} isModal
 * @param {string} [plainText]
 */
function findFooterLine(lines, isModal, plainText = '') {
  if (!lines.length) return '';
  if (!isModal) {
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].trim()) return lines[i];
    }
    return '';
  }
  const modalBox = pickForegroundModalBox(analyzeScreenGeometry(plainText || lines.join('\n')));
  if (modalBox) {
    const startCol0 = modalBox.x; // 1-based modalBox.x -> interior starts right after left border
    const endCol0 = modalBox.x - 1 + modalBox.w - 1;
    const innerRows = [];
    for (let row = modalBox.y; row < modalBox.y - 1 + modalBox.h - 1 && row < lines.length; row++) {
      innerRows.push(sliceLineCols(lines[row], startCol0, endCol0));
    }
    for (let i = innerRows.length - 1; i >= 0; i--) {
      const stripped = innerRows[i].trim();
      if (stripped && !BOX_BORDER_RE.test(stripped)) return innerRows[i];
    }
  }
  // Fallback for box-less modal test snippets: prefer the first non-empty non-border line after the last horizontal rule.
  let lastRuleIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (BOX_RULE_RE.test(lines[i])) {
      lastRuleIdx = i;
      break;
    }
  }
  if (lastRuleIdx >= 0) {
    for (let i = lastRuleIdx + 1; i < lines.length; i++) {
      const stripped = lines[i].replace(/^[│┃║|\s]+|[│┃║|\s]+$/g, '').trim();
      if (stripped && !BOX_BORDER_RE.test(lines[i])) return lines[i];
    }
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].trim() && !BOX_BORDER_RE.test(lines[i])) return lines[i];
  }
  return '';
}

/**
 * Count footer hint items and check against the footer item budget.
 * @param {string} plainText
 * @param {{ isModal?: boolean, maxFooterItems?: number }} [opts]
 */
export function checkFooterBudget(plainText, opts = {}) {
  const isModal = Boolean(opts.isModal);
  const budget =
    typeof opts.maxFooterItems === 'number'
      ? opts.maxFooterItems
      : isModal
        ? UX_BUDGETS.maxModalFooterItems
        : UX_BUDGETS.maxMainFooterItems;
  const clean = stripPlain(plainText);
  const lines = splitLines(clean);
  const footerLine = findFooterLine(lines, isModal, clean);
  const pairs = extractHintPairs(footerLine);
  const count = pairs.length;
  const zeroParserFailure = isModal && count === 0;
  return {
    ok: count <= budget && !zeroParserFailure,
    footerItems: count,
    budget,
    zeroParserFailure,
    footerLine: footerLine.trim(),
    pairs,
  };
}

/**
 * Count rendered selectable action rows in an Enter action-menu frame.
 * @param {string} plainText
 * @param {{ maxPrimaryMenuRows?: number }} [opts]
 */
export function checkPrimaryMenuRowBudget(plainText, opts = {}) {
  const budget = typeof opts.maxPrimaryMenuRows === 'number' ? opts.maxPrimaryMenuRows : UX_BUDGETS.maxPrimaryMenuRows;
  const lines = splitLines(plainText);
  const actionRows = [];
  let hasMoreOptionsRow = false;
  for (let i = 0; i < lines.length; i++) {
    const m = ACTION_ROW_RE.exec(lines[i]);
    if (m) {
      actionRows.push({ row: i + 1, index: Number(m[1]), text: lines[i].trim() });
      if (MORE_OPTIONS_RE.test(lines[i])) hasMoreOptionsRow = true;
    }
  }
  const realActions = actionRows.filter((r) => !MORE_OPTIONS_RE.test(r.text)).length;
  return {
    ok: actionRows.length > 0 && actionRows.length <= budget && realActions > 0,
    primaryActionRows: actionRows.length,
    realActions,
    hasMoreOptionsRow,
    budget,
    actionRows,
  };
}

/**
 * Detect unreachable digit shortcut labels (`[0]`, `[10]`+, or `1-10`+ ranges).
 * @param {string} plainText
 */
export function findUnreachableDigitLabels(plainText) {
  const lines = splitLines(plainText);
  const findings = [];
  lines.forEach((line, idx) => {
    for (const m of line.matchAll(UNREACHABLE_BRACKET_DIGIT_RE)) {
      findings.push({ row: idx + 1, label: `[${m[1]}]` });
    }
    for (const m of line.matchAll(UNREACHABLE_RANGE_RE)) {
      findings.push({ row: idx + 1, label: `1-${m[1]}` });
    }
  });
  return findings;
}

/**
 * Detect duplicate keycap/hint chrome within the footer or duplicated across header and footer.
 * @param {string} plainText
 * @param {{ isModal?: boolean }} [opts]
 */
export function findDuplicateChromeHints(plainText, opts = {}) {
  const clean = stripPlain(plainText);
  const lines = splitLines(clean);
  const duplicates = [];
  const footerLine = findFooterLine(lines, Boolean(opts.isModal), clean);
  const footerPairs = extractHintPairs(footerLine);

  const seenFooterKeys = new Set();
  for (const p of footerPairs) {
    const k = p.caseKey || p.key;
    if (seenFooterKeys.has(k)) {
      duplicates.push({ scope: 'footer', key: k, label: p.label });
    }
    seenFooterKeys.add(k);
  }

  if (!opts.isModal && lines.length >= 2) {
    const headerLines = lines.slice(0, Math.min(2, lines.length - 1));
    const headerPairs = headerLines.flatMap((l) => extractHintPairs(l));
    for (const hp of headerPairs) {
      const hk = hp.caseKey || hp.key;
      if (footerPairs.some((fp) => (fp.caseKey || fp.key) === hk && fp.label === hp.label)) {
        duplicates.push({ scope: 'header-footer', key: hk, label: hp.label });
      }
    }
  }

  return duplicates;
}

/**
 * Verify that the surface presents at least one actionable next step or dismissal hint
 * (zero dead ends).
 * @param {string} plainText
 * @param {{ id?: string, kind?: string }} [surface]
 */
export function checkDeadEndActionability(plainText, surface = {}) {
  const text = stripPlain(plainText);
  const nonEmptyLines = splitLines(text).filter((l) => l.trim().length > 0);
  if (nonEmptyLines.length === 0) {
    return { ok: false, deadEnds: 1, reason: 'Frame is completely blank' };
  }
  const hasAffordance = ACTIONABLE_AFFORDANCE_RE.test(text);
  if (!hasAffordance) {
    return {
      ok: false,
      deadEnds: 1,
      reason: `Surface "${surface.id || 'unknown'}" shows no visible action or escape affordance`,
    };
  }
  if (surface.kind === 'action-menu') {
    const menuCheck = checkPrimaryMenuRowBudget(text);
    if (menuCheck.realActions === 0) {
      return {
        ok: false,
        deadEnds: 1,
        reason: `Action menu "${surface.id || 'unknown'}" has zero actionable entries`,
      };
    }
  }
  return { ok: true, deadEnds: 0, reason: null };
}

/**
 * Verify that dismissing a modal/submenu restores the prior tab, selection, and scroll position.
 * @param {{ tab?: any, selected?: any, activeModal?: string | null, inspectorScroll?: number, scrollOffset?: number }} before
 * @param {{ tab?: any, selected?: any, activeModal?: string | null, inspectorScroll?: number, scrollOffset?: number }} after
 * @param {{ expectedModal?: string | null }} [opts]
 */
export function checkFocusScrollRestoration(before, after, opts = {}) {
  const expectedModal = opts.expectedModal ?? null;
  const violations = [];
  if (!before || !after) {
    return { ok: false, violations: [{ ruleId: 'focus-scroll-restoration', message: 'Missing before/after state snapshot' }] };
  }
  if ((after.activeModal ?? null) !== expectedModal) {
    violations.push({
      ruleId: 'focus-scroll-restoration',
      message: `Expected activeModal=${String(expectedModal)}, got ${String(after.activeModal ?? null)}`,
    });
  }
  if (before.tab !== undefined && after.tab !== before.tab) {
    violations.push({
      ruleId: 'focus-scroll-restoration',
      message: `Active tab drifted from ${String(before.tab)} to ${String(after.tab)}`,
    });
  }
  if (before.selected !== undefined) {
    const sameSel = JSON.stringify(before.selected) === JSON.stringify(after.selected);
    if (!sameSel) {
      violations.push({
        ruleId: 'focus-scroll-restoration',
        message: `Selection drifted from ${JSON.stringify(before.selected)} to ${JSON.stringify(after.selected)}`,
      });
    }
  }
  if (before.inspectorScroll !== undefined && after.inspectorScroll !== before.inspectorScroll) {
    violations.push({
      ruleId: 'focus-scroll-restoration',
      message: `inspectorScroll drifted from ${before.inspectorScroll} to ${after.inspectorScroll}`,
    });
  }
  if (before.scrollOffset !== undefined && after.scrollOffset !== before.scrollOffset) {
    violations.push({
      ruleId: 'focus-scroll-restoration',
      message: `scrollOffset drifted from ${before.scrollOffset} to ${after.scrollOffset}`,
    });
  }
  return { ok: violations.length === 0, violations };
}

/**
 * Check frame clipping, overflow, torn box borders, raw escape leaks, and JS artifacts.
 * @param {string} plainText
 * @param {{ cols?: number, rows?: number }} [dims]
 */
export function checkClippingAndGeometry(plainText, dims = {}) {
  const geometry = analyzeScreenGeometry(stripPlain(plainText), dims);
  const violations = [];
  if (geometry.incomplete) {
    violations.push({ ruleId: 'clipping-and-geometry', message: 'Geometry audit incomplete (oversized or truncated frame)' });
  }
  if (geometry.overflowLines.length > 0) {
    violations.push({
      ruleId: 'clipping-and-geometry',
      message: `${geometry.overflowLines.length} line(s) overflow viewport width ${geometry.cols}`,
    });
  }
  if (dims.rows > 0 && geometry.lineCount > dims.rows) {
    violations.push({
      ruleId: 'clipping-and-geometry',
      message: `Rendered ${geometry.lineCount} rows exceeding viewport height ${dims.rows}`,
    });
  }
  const torn = geometry.boxes.filter((b) => !b.closed);
  if (torn.length > 0) {
    violations.push({
      ruleId: 'clipping-and-geometry',
      message: `${torn.length} torn box border(s) detected`,
    });
  }
  if (geometry.rawEscLeaks.length > 0) {
    violations.push({
      ruleId: 'clipping-and-geometry',
      message: `${geometry.rawEscLeaks.length} raw ANSI escape fragment(s) visible in plain text`,
    });
  }
  if (geometry.jsArtifacts.length > 0) {
    violations.push({
      ruleId: 'clipping-and-geometry',
      message: `JS artifact visible: ${geometry.jsArtifacts.map((a) => a.match).join(', ')}`,
    });
  }
  return {
    ok: violations.length === 0,
    clippingCount: violations.length,
    geometry,
    violations,
  };
}

/**
 * Check for unredacted home paths, secrets, host identity tokens, or NO_COLOR leaks.
 * @param {string} plainText
 * @param {{ geometry?: any, identityTokens?: string[], noColor?: boolean, colorLeak?: boolean }} [opts]
 */
export function checkRedactionAndLeaks(plainText, opts = {}) {
  const clean = stripPlain(plainText);
  const geometry = opts.geometry || analyzeScreenGeometry(clean);
  const violations = [];
  if (geometry.unredactedHomePaths.length > 0) {
    violations.push({
      ruleId: 'redaction-leak',
      message: `${geometry.unredactedHomePaths.length} unredacted home path(s) visible`,
    });
  }
  const probe = clean.replace(MASKED_HOME_RE, '~');
  if (redactSmokeText(probe) !== probe) {
    violations.push({
      ruleId: 'redaction-leak',
      message: 'Secret or sensitive token pattern detected in frame text',
    });
  }
  for (const token of opts.identityTokens || []) {
    if (token && token.length >= 3 && clean.toLowerCase().includes(token.toLowerCase())) {
      violations.push({
        ruleId: 'redaction-leak',
        message: 'Host identity token leaked into captured frame',
      });
      break;
    }
  }
  if (opts.noColor && opts.colorLeak) {
    violations.push({
      ruleId: 'no-color-leak',
      message: 'ANSI color escape emitted under NO_COLOR',
    });
  }
  return { ok: violations.length === 0, leakCount: violations.length, violations };
}

/**
 * Detect when a severe notice is duplicated in both the bottom border toast pill and the footer row.
 * @param {string} plainText
 */
export function findDuplicateToastFooterNotices(plainText) {
  const lines = splitLines(plainText);
  if (lines.length < 2) return [];
  const footerLine = lines[lines.length - 1].trim();
  const borderLine = lines[lines.length - 2].trim();
  if (!footerLine || !borderLine) return [];
  const isNoticeFooter = NOTICE_BAR_RE.test(footerLine) || /\s+(?:\[Esc\]|Esc)\s+dismiss\s*$/.test(footerLine);
  if (!isNoticeFooter) return [];

  const footerMsg = footerLine
    .replace(/^(?:[^\s]{1,3}\s+)?(?:ERROR|NOTE):\s*/i, '')
    .replace(/^(?:[✓*·x!▲✗]|\[OK\])\s+/i, '')
    .replace(/\s+(?:\[!\]|!)\s+(?:\d+\s+errors?|report)\b.*$/i, '')
    .replace(/\s+(?:\[N\]|N)\s+log\b.*$/i, '')
    .replace(/\s+(?:\[Esc\]|Esc)\s+dismiss\b.*$/i, '')
    .replace(/[….]+$/, '')
    .trim()
    .toLowerCase();
  if (!footerMsg) return [];

  const borderSegs = borderLine
    .split(/[─━═\-╭╮╰╯┌┐└┘+│|]{2,}/)
    .map((s) =>
      s.trim()
        .replace(/^(?:[✗▲✓!*x·]|\[(?:OK|ERR)\])\s+/i, '')
        .replace(/\s+\[N\]\s*$/i, '')
        .replace(/[….]+$/, '')
        .trim()
        .toLowerCase()
    )
    .filter(Boolean);

  const findings = [];
  for (const toastMsg of borderSegs) {
    let overlap = footerMsg === toastMsg || (Math.min(footerMsg.length, toastMsg.length) >= 6 &&
      (footerMsg.startsWith(toastMsg) || toastMsg.startsWith(footerMsg)));
    if (!overlap && toastMsg.length >= 12 && footerMsg.length >= 12) {
      for (let i = 0; i <= toastMsg.length - 12; i += 4) {
        if (footerMsg.includes(toastMsg.slice(i, i + 12))) {
          overlap = true;
          break;
        }
      }
    }
    if (overlap) {
      findings.push({ row: lines.length - 1, footerRow: lines.length, toastText: toastMsg, footerText: footerMsg });
    }
  }
  return findings;
}

const GUIDE = 'docs/tui-style-guide.md';
const SECTIONS = {
  'footer-item-budget': '§7 Footers & Keycaps', 'footer-parity': '§7 Footers & Keycaps',
  'primary-menu-row-budget': '§8 Modals & Overlays', 'unreachable-digit-label': '§8 Modals & Overlays',
  'duplicate-chrome': '§6 Header & Status Chips', 'duplicate-toast-footer': '§9 Notices & Error Copy',
  'cryptic-label': '§4 Canonical Status & Label Vocabulary', 'raw-error-code': '§9 Notices & Error Copy',
  'unchanged-version': '§5 Tables, Columns & Truncation', 'clipping-and-geometry': '§5 Tables, Columns & Truncation',
  'dead-end-actionability': '§1 Design Principles', 'no-color-leak': '§11 Accessibility',
  'redaction-leak': '§10 Mouse, Hover & Input Safety',
};

function cite(ruleId, message) {
  return `${GUIDE} ${SECTIONS[ruleId]}: ${message}`;
}

// Keep arbitrary captured text (paths, diagnostics and identifiers) out of failure messages.
function checkPrimaryCopy(lines, surface) {
  const violations = [];
  const add = (ruleId, row, reason) => violations.push({ ruleId, severity: 'high', message: `Row ${row}: ${reason}` });
  lines.forEach((line, i) => {
    // A recorded error's diagnostic payload is evidence, not primary copy.
    if (surface.id === 'error-inbox' && /\bE-\d+\s+\d+x\s/.test(line)) return;
    if (/\b(?:unk|inst|Skl|SKL|Upd|Iss)\b/.test(line)) add('cryptic-label', i + 1, 'Spell out the label');
    if (/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+:/.test(line)) add('raw-error-code', i + 1, 'Replace the error code with an action');
    const cells = line.split(/[\s│┃|]+/);
    for (let j = 1; j < cells.length - 1; j++) {
      if (cells[j] !== '->' && cells[j] !== '→') continue;
      const normalize = (v) => v.replace(/^v(?=\d)/i, '');
      const left = normalize(cells[j - 1]);
      if (left && left === normalize(cells[j + 1])) {
        add('unchanged-version', i + 1, 'Show an unchanged version once');
        break;
      }
    }
  });
  return violations;
}

/** Compare the two actual captures before worst-case aggregation hides differences. */
export function checkFooterParity(frames) {
  const counts = new Map();
  const violations = [];
  for (const frame of frames) {
    const key = `${frame.screen}@${frame.viewport}`;
    const mode = frame.noColor && frame.icons === 'ascii' ? 'ascii' : !frame.noColor ? 'color' : null;
    if (!mode) continue;
    const pair = counts.get(key) ?? {};
    pair[mode] = frame.metrics.footerItems;
    counts.set(key, pair);
  }
  for (const [key, { color, ascii }] of counts) {
    if (color === undefined || ascii === undefined || color === ascii) continue;
    violations.push({ ruleId: 'footer-parity', message: cite('footer-parity', `${key}: color has ${color} hints, ASCII has ${ascii}`) });
  }
  return violations;
}

/**
 * Run every deterministic UX invariant on a single captured frame.
 * @param {string} plainText
 * @param {{
 *   surface?: { id?: string, kind?: string, modalId?: string | null, expectedKeypressesToFix?: number | null },
 *   viewport?: { cols?: number, rows?: number },
 *   ascii?: boolean,
 *   noColor?: boolean,
 *   colorLeak?: boolean,
 *   identityTokens?: string[],
 *   budgets?: Partial<typeof UX_BUDGETS>,
 * }} [ctx]
 */
export function evaluateFrameInvariants(plainText, ctx = {}) {
  // Only geometry sees the fixture marker. All copy checks see the actual displayed periods.
  const geometryText = ctx.ascii ? restoreAsciiCuts(plainText, '…') : plainText;
  const pathCuts = ctx.ascii ? plainText.split(ASCII_PATH_CUT).length - 1 : 0;
  if (ctx.ascii) plainText = restoreAsciiCuts(plainText);
  const surface = ctx.surface || {};
  const budgets = { ...UX_BUDGETS, ...ctx.budgets };
  const isModal = Boolean(surface.modalId) || ['modal', 'action-menu', 'submenu', 'picker'].includes(surface.kind);
  const lines = splitLines(plainText);

  const violations = checkPrimaryCopy(lines, surface);
  const footer = checkFooterBudget(plainText, {
    isModal,
    maxFooterItems: isModal ? budgets.maxModalFooterItems : budgets.maxMainFooterItems,
  });
  if (!footer.ok) {
    violations.push({
      ruleId: 'footer-item-budget',
      severity: footer.zeroParserFailure ? 'high' : 'medium',
      message: footer.zeroParserFailure
        ? 'Modal footer needs at least one readable key hint'
        : `Footer has ${footer.footerItems} items (budget <= ${footer.budget})`,
    });
  }

  let primaryActionRows = 0;
  if (surface.kind === 'action-menu') {
    const menuCheck = checkPrimaryMenuRowBudget(plainText, { maxPrimaryMenuRows: budgets.maxPrimaryMenuRows });
    primaryActionRows = menuCheck.primaryActionRows;
    if (!menuCheck.ok) {
      violations.push({
        ruleId: 'primary-menu-row-budget',
        severity: 'high',
        message: `Primary Enter menu has ${menuCheck.primaryActionRows} rows (${menuCheck.realActions} real actions; budget 1..${menuCheck.budget})`,
      });
    }
  }

  const unreachable = findUnreachableDigitLabels(plainText);
  if (unreachable.length > budgets.maxUnreachableDigits) {
    violations.push({
      ruleId: 'unreachable-digit-label',
      severity: 'high',
      message: `Unreachable digit shortcut(s): ${unreachable.map((u) => u.label).join(', ')}`,
    });
  }

  const dupes = findDuplicateChromeHints(plainText, { isModal });
  if (dupes.length > budgets.maxDuplicateChrome) {
    violations.push({
      ruleId: 'duplicate-chrome',
      severity: 'medium',
      message: `Duplicate header/footer chrome hint(s): ${dupes.map((d) => `${d.scope}:${d.key}`).join(', ')}`,
    });
  }

  const dupNotices = findDuplicateToastFooterNotices(plainText);
  if (dupNotices.length > budgets.maxDuplicateNotices) {
    violations.push({
      ruleId: 'duplicate-toast-footer',
      severity: 'high',
      message: 'Severe notice duplicated in both panel border toast and footer bar',
    });
  }

  const deadEnd = checkDeadEndActionability(plainText, surface);
  if (deadEnd.deadEnds > budgets.maxDeadEnds) {
    violations.push({
      ruleId: 'dead-end-actionability',
      severity: 'high',
      message: deadEnd.reason || 'Dead-end screen detected',
    });
  }

  const clip = checkClippingAndGeometry(geometryText, ctx.viewport || {});
  for (const v of clip.violations) {
    violations.push({ ...v, severity: 'high' });
  }

  const redact = checkRedactionAndLeaks(plainText, {
    geometry: clip.geometry,
    identityTokens: ctx.identityTokens,
    noColor: ctx.noColor,
    colorLeak: ctx.colorLeak,
  });
  for (const v of redact.violations) {
    violations.push({ ...v, severity: 'critical' });
  }

  const metrics = {
    rows: lines.length,
    footerItems: footer.footerItems,
    primaryActionRows,
    keypressesToFix: surface.expectedKeypressesToFix ?? null,
    deadEnds: deadEnd.deadEnds,
    unreachableDigits: unreachable.length,
    duplicateChrome: dupes.length,
    duplicateNotices: dupNotices.length,
    truncations: clip.geometry.truncations.length,
    ascii: Boolean(ctx.ascii),
    asciiPathTruncations: pathCuts,
    clipping: clip.clippingCount,
    redactionLeaks: redact.leakCount,
    violationCount: violations.length,
  };

  return {
    ok: violations.length === 0,
    metrics,
    violations: violations.map((v) => ({ ...v, message: cite(v.ruleId, v.message) })),
    geometry: clip.geometry,
  };
}

function initMetricBucket() {
  return {
    frames: 0,
    rows: 0,
    footerItems: 0,
    primaryActionRows: 0,
    keypressesToFix: null,
    deadEnds: 0,
    unreachableDigits: 0,
    duplicateChrome: 0,
    duplicateNotices: 0,
    truncations: 0,
    asciiTruncations: 0,
    asciiPathTruncations: 0,
    clipping: 0,
    redactionLeaks: 0,
    violationCount: 0,
  };
}

function accumulateMetricBucket(acc, m) {
  acc.frames += 1;
  acc.rows = Math.max(acc.rows, Number(m.rows) || 0);
  acc.footerItems = Math.max(acc.footerItems, Number(m.footerItems) || 0);
  acc.primaryActionRows = Math.max(acc.primaryActionRows, Number(m.primaryActionRows) || 0);
  if (typeof m.keypressesToFix === 'number') {
    acc.keypressesToFix = acc.keypressesToFix === null ? m.keypressesToFix : Math.max(acc.keypressesToFix, m.keypressesToFix);
  }
  acc.deadEnds = Math.max(acc.deadEnds, Number(m.deadEnds) || 0);
  acc.unreachableDigits = Math.max(acc.unreachableDigits, Number(m.unreachableDigits) || 0);
  acc.duplicateChrome = Math.max(acc.duplicateChrome, Number(m.duplicateChrome) || 0);
  acc.duplicateNotices = Math.max(acc.duplicateNotices, Number(m.duplicateNotices) || 0);
  const cuts = m.ascii ? 'asciiTruncations' : 'truncations';
  const pathCuts = m.asciiPathTruncations ?? 0;
  acc.asciiPathTruncations = Math.max(acc.asciiPathTruncations, pathCuts);
  acc[cuts] = Math.max(acc[cuts], (m.truncations ?? 0) - pathCuts);
  acc.clipping = Math.max(acc.clipping, Number(m.clipping) || 0);
  acc.redactionLeaks = Math.max(acc.redactionLeaks, Number(m.redactionLeaks) || 0);
  acc.violationCount += Number(m.violationCount) || 0;
}

/**
 * Aggregate per-frame invariant evaluations into per-surface worst-case metrics
 * (ready for `hm-qa/metrics/<date>.json` and downward-only PR ratchet comparisons).
 * @param {Array<{ surfaceId: string, kind?: string, fixture?: string, viewport?: string, variant?: string, metrics: any, violations?: any[] }>} frameResults
 */
export function aggregateSurfaceMetrics(frameResults) {
  /** @type {Record<string, any>} */
  const surfaces = {};
  for (const item of frameResults) {
    const id = item.surfaceId;
    const m = item.metrics || {};
    if (!surfaces[id]) {
      surfaces[id] = {
        id,
        kind: item.kind || 'unknown',
        fixture: item.fixture || 'default',
        ...initMetricBucket(),
        keypressesToFix: m.keypressesToFix ?? null,
        byViewport: {},
        violations: [],
      };
    }
    const acc = surfaces[id];
    accumulateMetricBucket(acc, m);
    if (typeof item.viewport === 'string' && item.viewport) {
      if (!acc.byViewport[item.viewport]) {
        acc.byViewport[item.viewport] = {
          ...initMetricBucket(),
          keypressesToFix: m.keypressesToFix ?? null,
        };
      }
      accumulateMetricBucket(acc.byViewport[item.viewport], m);
    }
    for (const v of item.violations || []) {
      const key = `${v.ruleId}:${v.message}`;
      if (!acc.violations.some((e) => `${e.ruleId}:${e.message}` === key)) {
        acc.violations.push({
          ruleId: v.ruleId,
          severity: v.severity || 'medium',
          message: v.message,
          viewport: item.viewport || null,
          variant: item.variant || null,
        });
      }
    }
  }

  const list = Object.values(surfaces);
  /** @type {Record<string, any>} */
  const summaryByViewport = {};
  for (const s of list) {
    for (const [vp, vm] of Object.entries(s.byViewport || {})) {
      if (!summaryByViewport[vp]) {
        summaryByViewport[vp] = { surfaces: 0, totalViolations: 0, maxFooterItems: 0, totalClipping: 0, totalDuplicateNotices: 0 };
      }
      summaryByViewport[vp].surfaces += 1;
      summaryByViewport[vp].totalViolations += vm.violationCount;
      summaryByViewport[vp].maxFooterItems = Math.max(summaryByViewport[vp].maxFooterItems, vm.footerItems);
      summaryByViewport[vp].totalClipping += vm.clipping;
      summaryByViewport[vp].totalDuplicateNotices += vm.duplicateNotices;
    }
  }
  const summary = {
    surfaces: list.length,
    frames: frameResults.length,
    totalViolations: list.reduce((s, x) => s + x.violationCount, 0),
    brokenBudgets: list.filter((x) => x.violationCount > 0).length,
    maxFooterItems: Math.max(0, ...list.map((x) => x.footerItems)),
    maxPrimaryActionRows: Math.max(0, ...list.map((x) => x.primaryActionRows)),
    totalDeadEnds: list.reduce((s, x) => s + x.deadEnds, 0),
    totalUnreachableDigits: list.reduce((s, x) => s + x.unreachableDigits, 0),
    totalDuplicateChrome: list.reduce((s, x) => s + x.duplicateChrome, 0),
    totalDuplicateNotices: list.reduce((s, x) => s + x.duplicateNotices, 0),
    totalClipping: list.reduce((s, x) => s + x.clipping, 0),
    totalRedactionLeaks: list.reduce((s, x) => s + x.redactionLeaks, 0),
    byViewport: summaryByViewport,
  };
  return { summary, surfaces };
}

const METRIC_SECTIONS = {
  footerItems: '§7', primaryActionRows: '§8', keypressesToFix: '§1', deadEnds: '§1', unreachableDigits: '§8',
  duplicateChrome: '§6', duplicateNotices: '§9', truncations: '§5 Tables, Columns & Truncation',
  asciiPathTruncations: '§5 Tables, Columns & Truncation',
  asciiTruncations: '§5 Tables, Columns & Truncation', clipping: '§5', redactionLeaks: '§10', violationCount: '§12',
};
const RATCHET_METRICS = Object.keys(METRIC_SECTIONS);

function compareMetricBucket(id, base, cur, regressions, improvements, viewport = null) {
  const label = viewport ? `${id}@${viewport}` : id;
  for (const metric of RATCHET_METRICS) {
    const bVal = base[metric];
    const cVal = cur[metric];
    if (typeof bVal !== 'number' || typeof cVal !== 'number') continue;
    if (cVal > bVal) {
      regressions.push({
        surfaceId: id,
        ...(viewport ? { viewport } : {}),
        metric,
        baseline: bVal,
        current: cVal,
        delta: cVal - bVal,
        message: `${GUIDE} ${METRIC_SECTIONS[metric]}: ${label}: ${metric} regressed ${bVal} -> ${cVal}`,
      });
    } else if (cVal < bVal) {
      improvements.push({
        surfaceId: id,
        ...(viewport ? { viewport } : {}),
        metric,
        baseline: bVal,
        current: cVal,
        delta: cVal - bVal,
      });
    }
  }
}

/**
 * Downward-only PR regression comparison: fails only when any surface metric worsens compared to
 * `baseline` OR introduces a new hard-budget violation. Improvements pass and are reported.
 * @param {{ surfaces?: Record<string, any> } | null} baseline
 * @param {{ surfaces?: Record<string, any> }} current
 */
export function compareUxMetrics(baseline, current) {
  const baseSurfaces = baseline?.surfaces || {};
  const curSurfaces = current?.surfaces || {};
  const regressions = [];
  const improvements = [];

  for (const [id, cur] of Object.entries(curSurfaces).sort(([a], [b]) => a.localeCompare(b))) {
    const base = baseSurfaces[id] || null;
    if (!base) {
      // Newly added surface must have zero invariant violations.
      if ((cur.violationCount || 0) > 0) {
        regressions.push({
          surfaceId: id,
          metric: 'violationCount',
          baseline: 0,
          current: cur.violationCount,
          message: `${GUIDE} §12: New surface "${id}" has ${cur.violationCount} UX invariant violation(s)`,
        });
      }
      continue;
    }
    compareMetricBucket(id, base, cur, regressions, improvements);
    if (cur.byViewport && typeof cur.byViewport === 'object') {
      for (const [vp, curVp] of Object.entries(cur.byViewport).sort(([a], [b]) => a.localeCompare(b))) {
        const baseVp = base.byViewport?.[vp] || null;
        if (!baseVp) {
          if ((curVp.violationCount || 0) > 0) {
            regressions.push({
              surfaceId: id,
              viewport: vp,
              metric: 'violationCount',
              baseline: 0,
              current: curVp.violationCount,
              message: `${GUIDE} §12: New viewport "${id}@${vp}" has ${curVp.violationCount} UX invariant violation(s)`,
            });
          }
          continue;
        }
        compareMetricBucket(id, baseVp, curVp, regressions, improvements, vp);
      }
    }
  }

  return {
    ok: regressions.length === 0,
    regressions,
    improvements,
  };
}

/**
 * Generate a Markdown UX Delta summary table comparing a previous release tag's metrics
 * against the release candidate's metrics (Part 4: Closed Release Loop).
 * @param {{ version?: string, surfaces?: Record<string, any> }} prevMetrics
 * @param {{ version?: string, surfaces?: Record<string, any> }} nextMetrics
 */
export function formatUxDeltaMarkdown(prevMetrics, nextMetrics) {
  const prevSurfaces = prevMetrics?.surfaces || {};
  const nextSurfaces = nextMetrics?.surfaces || {};
  const allIds = [...new Set([...Object.keys(prevSurfaces), ...Object.keys(nextSurfaces)])].sort();
  const prevLabel = prevMetrics?.version || 'previous';
  const nextLabel = nextMetrics?.version || 'current';
  const tracked = ['footerItems', 'primaryActionRows', 'keypressesToFix', 'deadEnds', 'unreachableDigits', 'duplicateChrome', 'truncations', 'asciiTruncations', 'asciiPathTruncations', 'clipping', 'redactionLeaks'];

  const rows = [];
  let improvedCount = 0;
  let regressedCount = 0;

  for (const id of allIds) {
    const p = prevSurfaces[id];
    const n = nextSurfaces[id];
    if (!p && n) {
      rows.push(`| \`${id}\` | added | new surface (${n.violationCount || 0} violation(s)) |`);
      if ((n.violationCount || 0) > 0) regressedCount += 1;
      continue;
    }
    if (p && !n) {
      rows.push(`| \`${id}\` | removed | — |`);
      continue;
    }
    const changes = [];
    let dir = 0;
    for (const metric of tracked) {
      const a = p[metric];
      const b = n[metric];
      if (typeof a !== 'number' || typeof b !== 'number' || a === b) continue;
      const sign = b - a > 0 ? `+${b - a}` : `${b - a}`;
      changes.push(`${metric}: ${a} -> ${b} (${sign})`);
      if (b > a) dir = 1;
      else if (dir === 0) dir = -1;
    }
    if (!changes.length) continue;
    const status = dir > 0 ? 'regressed' : 'improved';
    if (dir > 0) regressedCount += 1;
    else improvedCount += 1;
    rows.push(`| \`${id}\` | ${status} | ${changes.join(', ')} |`);
  }

  const lines = [
    `## UX Delta (${prevLabel} -> ${nextLabel})`,
    '',
    `Surfaces compared: ${allIds.length} · Improved: ${improvedCount} · Regressed: ${regressedCount}`,
    '',
  ];
  if (rows.length === 0) {
    lines.push('No UX metric changes between releases.');
  } else {
    lines.push('| Surface | Status | Metric Delta |');
    lines.push('| --- | --- | --- |');
    lines.push(...rows);
  }
  lines.push('');
  return lines.join('\n');
}
