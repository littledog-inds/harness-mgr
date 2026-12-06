// Truecolor-aware TUI styling, semantic theme tokens, box-drawing primitives, and text layout helpers
// Follows tui-design system: NO_COLOR precedence, transparent base, selectable truecolor/ANSI-16 themes, shape+label status.

import { THEMES, DEFAULT_THEME_ID, getThemeById } from './themes.js';

const ENV_TRUECOLOR =
  process.env.COLORTERM === 'truecolor' ||
  process.env.COLORTERM === '24bit' ||
  Boolean(process.env.WT_SESSION) ||
  process.platform === 'win32';

let colorEnabledOverride = null;

function hasEnvNoColor() {
  return Boolean(process.env.NO_COLOR && process.env.NO_COLOR.length > 0);
}

export function isColorEnabled() {
  if (colorEnabledOverride !== null) return colorEnabledOverride;
  return !hasEnvNoColor();
}

function hasTruecolor() {
  return isColorEnabled() && ENV_TRUECOLOR;
}

const fgRgb = (r, g, b) => (s) =>
  !isColorEnabled()
    ? String(s)
    : hasTruecolor()
      ? `\x1b[38;2;${r};${g};${b}m${s}\x1b[39m`
      : String(s);
const fgTuple = ([r, g, b]) => fgRgb(r, g, b);
const bgTupleCode = ([r, g, b]) => `\x1b[48;2;${r};${g};${b}m`;
const wrap = (open, close = '\x1b[0m') => (s) => (!isColorEnabled() ? String(s) : `${open}${s}${close}`);
const fgColor = (r, g, b, ansiOpen) => (s) => {
  if (!isColorEnabled()) return String(s);
  if (hasTruecolor()) return `\x1b[38;2;${r};${g};${b}m${s}\x1b[39m`;
  return `${ansiOpen}${s}\x1b[39m`;
};

// Legacy-compatible styling helpers (used by CLI subcommands too)
export const c = {
  get reset() {
    return isColorEnabled() ? '\x1b[0m' : '';
  },
  bold: wrap('\x1b[1m', '\x1b[22m'),
  dim: wrap('\x1b[2m', '\x1b[22m'),
  underline: wrap('\x1b[4m', '\x1b[24m'),
  red: fgColor(224, 108, 117, '\x1b[31m'),
  green: fgColor(126, 198, 153, '\x1b[32m'),
  yellow: fgColor(229, 169, 60, '\x1b[33m'),
  blue: fgColor(124, 167, 217, '\x1b[34m'),
  magenta: fgColor(198, 138, 180, '\x1b[35m'),
  cyan: fgColor(124, 185, 194, '\x1b[36m'),
  white: fgColor(226, 230, 238, '\x1b[37m'),
  gray: fgColor(116, 124, 138, '\x1b[90m'),
  inverse: wrap('\x1b[7m', '\x1b[27m'),
};

const ansi16 = {
  red: wrap('\x1b[31m', '\x1b[39m'),
  green: wrap('\x1b[32m', '\x1b[39m'),
  yellow: wrap('\x1b[33m', '\x1b[39m'),
  blue: wrap('\x1b[34m', '\x1b[39m'),
  cyan: wrap('\x1b[36m', '\x1b[39m'),
  gray: wrap('\x1b[90m', '\x1b[39m'),
};

function buildThemeTokens(spec) {
  if (!isColorEnabled() || !hasTruecolor() || spec.ansiOnly || !spec.palette) {
    return {
      accent: ansi16.yellow,
      accent2: ansi16.cyan,
      ok: ansi16.green,
      warn: ansi16.yellow,
      err: ansi16.red,
      info: ansi16.blue,
      text: (s) => String(s),
      subtle: ansi16.gray,
      muted: ansi16.gray,
      border: ansi16.gray,
      borderFocus: ansi16.yellow,
      selBg: '\x1b[7m',
      selReset: '\x1b[27m',
      tabActive: (s) =>
        !isColorEnabled() ? `\x1b[1m\x1b[4m${s}\x1b[24m\x1b[22m` : `\x1b[7m\x1b[1m${s}\x1b[0m`,
      keyCap: (k) => (!isColorEnabled() ? `[${k}]` : `[${c.bold(ansi16.yellow(k))}]`),
      chip: (text, colorFn) => (!isColorEnabled() ? `[${text}]` : colorFn(`[${text}]`)),
    };
  }

  const p = spec.palette;
  const tabBg = bgTupleCode(p.tabBg);
  const chipBg = bgTupleCode(p.chipBg);
  const [ar, ag, ab] = p.accent;
  const accentFgCode = `\x1b[38;2;${ar};${ag};${ab}m`;

  return {
    accent: fgTuple(p.accent),
    accent2: fgTuple(p.accent2),
    ok: fgTuple(p.ok),
    warn: fgTuple(p.warn),
    err: fgTuple(p.err),
    info: fgTuple(p.info),
    text: fgTuple(p.text),
    subtle: fgTuple(p.subtle),
    muted: fgTuple(p.muted),
    border: fgTuple(p.border),
    borderFocus: fgTuple(p.borderFocus),
    selBg: bgTupleCode(p.selBg),
    selReset: '\x1b[49m',
    tabActive: (s) =>
      !isColorEnabled() ? `\x1b[1m\x1b[4m${s}\x1b[24m\x1b[22m` : `${tabBg}${accentFgCode}\x1b[1m${s}\x1b[0m`,
    keyCap: (k) => (!isColorEnabled() ? `[${k}]` : `${tabBg}${accentFgCode} ${k} \x1b[0m`),
    chip: (text, colorFn) => (!isColorEnabled() ? `[${text}]` : `${chipBg}${colorFn(` ${text} `)}\x1b[0m`),
  };
}

let currentThemeSpec = getThemeById(DEFAULT_THEME_ID);
export const theme = buildThemeTokens(currentThemeSpec);

export function setColorEnabled(enabled) {
  colorEnabledOverride = enabled === null || enabled === undefined ? null : Boolean(enabled);
  Object.assign(theme, buildThemeTokens(currentThemeSpec));
  return isColorEnabled();
}

export function setTheme(id) {
  currentThemeSpec = getThemeById(id);
  Object.assign(theme, buildThemeTokens(currentThemeSpec));
  return currentThemeSpec;
}

export function getTheme() {
  return currentThemeSpec;
}

export function listThemes() {
  return THEMES;
}

export function renderThemeSwatches(spec) {
  if (!isColorEnabled()) return '[mono]';
  if (spec.ansiOnly || !spec.palette || !hasTruecolor()) {
    return `${ansi16.yellow('■')}${ansi16.cyan('■')}${ansi16.green('■')}${ansi16.red('■')}${ansi16.blue('■')}`;
  }
  const p = spec.palette;
  return [p.accent, p.accent2, p.ok, p.warn, p.err].map((rgb) => fgTuple(rgb)('■')).join('');
}

const BOX_UNICODE = {
  tl: '╭',
  tr: '╮',
  bl: '╰',
  br: '╯',
  h: '─',
  v: '│',
  teeL: '├',
  teeR: '┤',
  cross: '┼',
};

const BOX_ASCII = {
  tl: '+',
  tr: '+',
  bl: '+',
  br: '+',
  h: '-',
  v: '|',
  teeL: '+',
  teeR: '+',
  cross: '+',
};

export const BOX = { ...BOX_UNICODE };

export const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

const ICONS_UNICODE = {
  brand: '◆',
  pointer: '▸',
  star: '★',
  ok: '●',
  update: '▲',
  ahead: '◆',
  error: '✗',
  warn: '▲',
  auto: '◇',
  shim: '○',
  avail: '○',
  dup: '▲',
  old: '◇',
  run: '●',
  stop: '○',
  desktop: '●',
  cli: '●',
  pathOk: '●',
  pathOff: '▲',
  check: '✓',
  cancel: '⊘',
  tabInstalled: '',
  tabDiscover: '',
  tabDoctor: '',
  tabWsl: '',
  tabDesktop: '',
  tabEcosystem: '',
};

// Standard Nerd Fonts v3 single-width BMP PUA glyphs (aligned in JetBrainsMono NF / Cascadia NF / Meslo NF)
const ICONS_NERD = {
  brand: '\uf489',       // nf-oct-terminal
  pointer: '\uf460',     // nf-oct-chevron_right
  star: '\uf005',        // nf-fa-star
  ok: '\uf058',          // nf-fa-check_circle
  update: '\uf0aa',      // nf-fa-arrow_circle_up
  ahead: '\uf135',       // nf-fa-rocket
  error: '\uf057',       // nf-fa-times_circle
  warn: '\uf071',        // nf-fa-warning
  auto: '\uf021',        // nf-fa-refresh
  shim: '\uf0c1',        // nf-fa-link
  avail: '\uf10c',       // nf-fa-circle_o
  dup: '\uf0c5',         // nf-fa-copy
  old: '\uf1f8',         // nf-fa-trash
  run: '\uf04b',         // nf-fa-play
  stop: '\uf04d',        // nf-fa-stop
  desktop: '\uf108',     // nf-fa-desktop
  cli: '\uf489',         // nf-oct-terminal
  pathOk: '\uf058',      // nf-fa-check_circle
  pathOff: '\uf071',     // nf-fa-warning
  check: '\uf42e',       // nf-oct-check
  cancel: '\uf05e',      // nf-fa-ban
  tabInstalled: '\uf487',// nf-oct-package
  tabDiscover: '\uf422', // nf-oct-search
  tabDoctor: '\uf0ad',   // nf-fa-wrench
  tabWsl: '\uf17c',      // nf-fa-linux
  tabDesktop: '\uf108',  // nf-fa-desktop
  tabEcosystem: '\uf0e8',// nf-fa-sitemap (MCP/Skills/Configs)
};

const ICONS_ASCII = {
  brand: '#',
  pointer: '>',
  star: '*',
  ok: '+',
  update: '^',
  ahead: '>',
  error: 'x',
  warn: '!',
  auto: '~',
  shim: '-',
  avail: 'o',
  dup: '=',
  old: '~',
  run: '>',
  stop: '.',
  desktop: '@',
  cli: '$',
  pathOk: '+',
  pathOff: '!',
  check: '+',
  cancel: 'x',
  tabInstalled: '#',
  tabDiscover: '?',
  tabDoctor: '+',
  tabWsl: '~',
  tabDesktop: '@',
  tabEcosystem: '&',
};

let currentIconMode = 'unicode';
export const icons = { ...ICONS_UNICODE };

export function setIconMode(mode) {
  if (mode === 'ascii') {
    currentIconMode = 'ascii';
    Object.assign(icons, ICONS_ASCII);
    Object.assign(BOX, BOX_ASCII);
    return currentIconMode;
  }
  currentIconMode = mode === 'nerd' ? 'nerd' : 'unicode';
  Object.assign(icons, currentIconMode === 'nerd' ? ICONS_NERD : ICONS_UNICODE);
  Object.assign(BOX, BOX_UNICODE);
  return currentIconMode;
}

export function getIconMode() {
  return currentIconMode;
}

/**
 * Strip ANSI SGR / OSC / control codes from untrusted display strings.
 */
export function sanitizeText(str) {
  return String(str ?? '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\t/g, '  ')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
}

const ANSI_SGR_OR_OSC8_RE = /\x1b(?:\[[0-9;]*m|\]8;[^\x07\x1b]*(?:\x07|\x1b\\))/g;
const OSC8_CTRL_RE = /[\x00-\x1f\x7f-\x9f]/g;

export function stripAnsi(str) {
  return String(str ?? '').replace(ANSI_SGR_OR_OSC8_RE, '');
}

/**
 * Format an OSC-8 terminal hyperlink safely for http(s) URLs.
 * Strips control characters from both label and URL; falls back to plain sanitized label
 * when disabled, non-TTY (by default), or when the URL is not a valid http(s) URL.
 */
export function formatOsc8Link(label, url, options = {}) {
  const safeLabel = sanitizeText(label).replace(OSC8_CTRL_RE, '');
  const enabled = options?.enabled;
  const useOsc8 = enabled !== undefined ? Boolean(enabled) : isColorEnabled() && Boolean(process.stdout?.isTTY);
  if (!useOsc8 || typeof url !== 'string') return safeLabel;

  const cleanUrl = url.replace(OSC8_CTRL_RE, '').trim();
  if (!/^https?:\/\//i.test(cleanUrl)) return safeLabel;

  let safeUrl = null;
  try {
    const parsed = new URL(cleanUrl);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      safeUrl = (/\s/.test(cleanUrl) ? parsed.href : cleanUrl).replace(OSC8_CTRL_RE, '');
    }
  } catch {
    return safeLabel;
  }
  if (!safeUrl) return safeLabel;
  return `\x1b]8;;${safeUrl}\x07${safeLabel}\x1b]8;;\x07`;
}

/**
 * Return the terminal cell width (0, 1, or 2) of a Unicode code point.
 * Keeps BMP Nerd Font PUA (U+E000..U+F8FF) and box-drawing/symbols at 1 cell
 * to match Windows Terminal / JetBrainsMono NF rendering.
 */
let GRAPHEME_SEGMENTER = null;
try {
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    GRAPHEME_SEGMENTER = new Intl.Segmenter('en', { granularity: 'grapheme' });
  }
} catch {
  GRAPHEME_SEGMENTER = null;
}
const EXTENDED_PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u;
const EMOJI_PRESENTATION_RE = /\p{Emoji_Presentation}/u;
const ZERO_WIDTH_MARK_RE = /^(?:\p{Mn}|\p{Me}|\p{Cf})$/u;
const COMBINING_EXTEND_RE = /^(?:\p{Mn}|\p{Me})$/u;
const SKIN_TONE_MOD_RE = /^[\u{1F3FB}-\u{1F3FF}]$/u;
const TAG_CHAR_RE = /^[\u{E0020}-\u{E007F}]$/u;
const REGIONAL_INDICATOR_RE = /^[\u{1F1E6}-\u{1F1FF}]$/u;
const REGIONAL_INDICATOR_PAIR_RE = /^[\u{1F1E6}-\u{1F1FF}]{2}$/u;

function hangulSyllableType(ch) {
  const cp = ch.codePointAt(0);
  if ((cp >= 0x1100 && cp <= 0x115f) || (cp >= 0xa960 && cp <= 0xa97c)) return 'L';
  if ((cp >= 0x1160 && cp <= 0x11a7) || (cp >= 0xd7b0 && cp <= 0xd7c6)) return 'V';
  if ((cp >= 0x11a8 && cp <= 0x11ff) || (cp >= 0xd7cb && cp <= 0xd7fb)) return 'T';
  if (cp >= 0xac00 && cp <= 0xd7a3) return (cp - 0xac00) % 28 === 0 ? 'LV' : 'LVT';
  return null;
}

function canJoinHangul(prevType, nextType) {
  if (!prevType || !nextType) return false;
  // UAX #29 GB6: L × (L | V | LV | LVT)
  if (prevType === 'L') return nextType === 'L' || nextType === 'V' || nextType === 'LV' || nextType === 'LVT';
  // UAX #29 GB7: (LV | V) × (V | T)
  if (prevType === 'LV' || prevType === 'V') return nextType === 'V' || nextType === 'T';
  // UAX #29 GB8: (LVT | T) × T
  if (prevType === 'LVT' || prevType === 'T') return nextType === 'T';
  return false;
}

export function* fallbackSegmentGraphemes(str) {
  const cps = Array.from(str);
  let i = 0;
  while (i < cps.length) {
    let cluster = cps[i++];

    if (cluster === '\r' && i < cps.length && cps[i] === '\n') {
      cluster += cps[i++];
      yield cluster;
      continue;
    }

    if (REGIONAL_INDICATOR_RE.test(cluster) && i < cps.length && REGIONAL_INDICATOR_RE.test(cps[i])) {
      cluster += cps[i++];
    } else {
      let prevHangul = hangulSyllableType(cluster);
      while (prevHangul && i < cps.length) {
        const nextHangul = hangulSyllableType(cps[i]);
        if (!canJoinHangul(prevHangul, nextHangul)) break;
        cluster += cps[i++];
        prevHangul = nextHangul;
      }
    }

    while (i < cps.length) {
      const next = cps[i];
      if (next === '\u200d') {
        const canJoinPictographic =
          !cluster.endsWith('\u200d') && EXTENDED_PICTOGRAPHIC_RE.test(cluster);
        cluster += cps[i++];
        if (canJoinPictographic && i < cps.length && EXTENDED_PICTOGRAPHIC_RE.test(cps[i])) {
          cluster += cps[i++];
        }
        continue;
      }
      if (
        next === '\ufe0e' ||
        next === '\ufe0f' ||
        next === '\u20e3' ||
        COMBINING_EXTEND_RE.test(next) ||
        SKIN_TONE_MOD_RE.test(next) ||
        TAG_CHAR_RE.test(next)
      ) {
        cluster += cps[i++];
        continue;
      }
      break;
    }

    yield cluster;
  }
}

export function* segmentGraphemes(str) {
  if (GRAPHEME_SEGMENTER) {
    for (const { segment } of GRAPHEME_SEGMENTER.segment(str)) {
      yield segment;
    }
    return;
  }
  yield* fallbackSegmentGraphemes(str);
}

export function codePointDisplayWidth(cp) {
  if (typeof cp !== 'number' || !Number.isFinite(cp) || cp < 0) return 0;

  // Fast path: printable ASCII
  if (cp >= 0x20 && cp <= 0x7e) return 1;

  // Control characters (C0, DEL, C1)
  if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) return 0;

  // Zero-width: combining diacritical marks, variation selectors, ZWJ/ZWS/bidi/BOM
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    cp === 0xfeff ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  ) {
    return 0;
  }

  // BMP Nerd Font Private Use Area stays 1 cell
  if (cp >= 0xe000 && cp <= 0xf8ff) return 1;

  // Double-width: Hangul Jamo, CJK blocks, Supplementary CJK, and common Emoji blocks
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x231a && cp <= 0x231b) ||
    (cp >= 0x23e9 && cp <= 0x23ec) ||
    cp === 0x23f0 ||
    cp === 0x23f3 ||
    (cp >= 0x25fd && cp <= 0x25fe) ||
    (cp >= 0x2614 && cp <= 0x2615) ||
    (cp >= 0x2648 && cp <= 0x2653) ||
    cp === 0x267f ||
    cp === 0x2693 ||
    cp === 0x26a1 ||
    (cp >= 0x26aa && cp <= 0x26ab) ||
    (cp >= 0x26bd && cp <= 0x26be) ||
    (cp >= 0x26c4 && cp <= 0x26c5) ||
    cp === 0x26ce ||
    cp === 0x26d4 ||
    cp === 0x26ea ||
    (cp >= 0x26f2 && cp <= 0x26f3) ||
    cp === 0x26f5 ||
    cp === 0x26fa ||
    cp === 0x26fd ||
    cp === 0x2705 ||
    (cp >= 0x270a && cp <= 0x270b) ||
    cp === 0x2728 ||
    cp === 0x274c ||
    cp === 0x274e ||
    (cp >= 0x2753 && cp <= 0x2755) ||
    cp === 0x2757 ||
    (cp >= 0x2795 && cp <= 0x2797) ||
    cp === 0x27b0 ||
    cp === 0x27bf ||
    (cp >= 0x2b1b && cp <= 0x2b1c) ||
    cp === 0x2b50 ||
    cp === 0x2b55 ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x20000 && cp <= 0x3fffd) ||
    (cp >= 0x1f000 && cp <= 0x1faff && EMOJI_PRESENTATION_RE.test(String.fromCodePoint(cp)))
  ) {
    return 2;
  }

  return 1;
}

/**
 * Compute terminal display cell width of a single grapheme cluster (0, 1, or 2 cells).
 * Handles ZWJ emoji sequences (`👩‍💻` = 2), VS16 emoji presentation (`⚙️` = 2),
 * keycaps (`1️⃣` = 2), regional indicator flags (`🇺🇸` = 2), combining marks (`e\u0301` = 1),
 * text-presentation symbols (`©`, `™` = 1), CJK wide characters (`中` = 2), and BMP Nerd Font PUA glyphs (`\uf120` = 1).
 */
export function graphemeDisplayWidth(seg) {
  if (!seg) return 0;
  // Fast path for single ASCII characters
  if (seg.length === 1) {
    const c = seg.charCodeAt(0);
    if (c >= 0x20 && c < 0x7f) return 1;
    if (c < 0x20 || c === 0x7f) return 0;
  }

  const firstCp = seg.codePointAt(0);
  // Keep BMP Private Use Area (Nerd Font icons) at 1 cell
  if (firstCp >= 0xe000 && firstCp <= 0xf8ff) return 1;

  // Regional indicator flag pairs, ZWJ emoji sequences, keycaps, VS16 emoji presentation, or default-emoji glyphs
  if (REGIONAL_INDICATOR_PAIR_RE.test(seg) || seg.includes('\u20e3')) return 2;
  if (seg.includes('\ufe0e') && EXTENDED_PICTOGRAPHIC_RE.test(seg)) return 1;
  if (seg.includes('\u200d') && EXTENDED_PICTOGRAPHIC_RE.test(seg)) return 2;
  if (seg.includes('\ufe0f') && (EXTENDED_PICTOGRAPHIC_RE.test(seg) || firstCp >= 0x2000)) return 2;
  if (EMOJI_PRESENTATION_RE.test(seg) && !seg.includes('\ufe0e')) return 2;

  let width = 0;
  for (const ch of seg) {
    if (ZERO_WIDTH_MARK_RE.test(ch)) continue;
    width += codePointDisplayWidth(ch.codePointAt(0));
  }
  return width > 2 ? 2 : width;
}

export function visibleLength(str) {
  const clean = stripAnsi(str).replace(/\t/g, '  ');
  let width = 0;
  for (const segment of segmentGraphemes(clean)) {
    width += graphemeDisplayWidth(segment);
  }
  return width;
}

export function truncateVisible(str, maxWidth) {
  const raw = String(str ?? '').replace(/\t/g, '  ');
  if (maxWidth <= 0) return '';
  if (visibleLength(raw) <= maxWidth) return raw;

  // Segment the ANSI-stripped visible text ONCE so ANSI SGR/OSC-8 codes inside a grapheme
  // cluster (e.g. between ZWJ emoji code points) never split the grapheme on truncation.
  const ansiRe = /\x1b(?:\[[0-9;]*m|\]8;[^\x07\x1b]*(?:\x07|\x1b\\))/g;
  const plain = stripAnsi(raw);
  const limit = Math.max(0, maxWidth - 1);
  const suffix = '…' + (isColorEnabled() ? '\x1b[0m' : '');

  let out = '';
  let vis = 0;
  let rawIdx = 0;
  let inOsc8 = false;

  const consumeAnsiAtRaw = () => {
    while (rawIdx < raw.length && raw.charCodeAt(rawIdx) === 0x1b) {
      ansiRe.lastIndex = rawIdx;
      const m = ansiRe.exec(raw);
      if (m && m.index === rawIdx) {
        const seq = m[0];
        if (seq.startsWith('\x1b]8;')) {
          inOsc8 = seq !== '\x1b]8;;\x07' && seq !== '\x1b]8;;\x1b\\';
        }
        out += seq;
        rawIdx += seq.length;
      } else {
        break;
      }
    }
  };

  for (const segment of segmentGraphemes(plain)) {
    const w = graphemeDisplayWidth(segment);
    if (vis + w > limit) {
      return out + (inOsc8 ? '\x1b]8;;\x07' : '') + suffix;
    }
    let remaining = segment.length;
    while (remaining > 0 && rawIdx < raw.length) {
      consumeAnsiAtRaw();
      if (rawIdx >= raw.length) break;
      out += raw[rawIdx++];
      remaining--;
    }
    vis += w;
  }
  consumeAnsiAtRaw();
  return out;
}

export function padRight(str, width) {
  const s = String(str ?? '').replace(/\t/g, '  ');
  if (width <= 0) return '';
  const len = visibleLength(s);
  if (len === width) return s;
  if (len > width) {
    const truncated = truncateVisible(s, width);
    const truncLen = visibleLength(truncated);
    return truncLen < width ? truncated + ' '.repeat(width - truncLen) : truncated;
  }
  return s + ' '.repeat(width - len);
}

/**
 * Highlight an entire row with a subtle background while keeping foreground colors intact.
 */
export function paintSelectedRow(content, width) {
  const padded = padRight(content, width);
  if (!isColorEnabled()) return `\x1b[7m${stripAnsi(padded)}\x1b[27m`;
  // Re-apply selection background after any inner full reset (\x1b[0m)
  const preserved = padded.replace(/\x1b\[0m/g, `\x1b[0m${theme.selBg}`);
  return `${theme.selBg}${preserved}\x1b[0m`;
}

/**
 * Linear O(n) single-pass splitter for a single unbroken token into chunks of at most `maxWidth` cells.
 */
function splitTokenByWidth(str, maxWidth) {
  const chunks = [];
  let cur = '';
  let curW = 0;
  for (const segment of segmentGraphemes(str)) {
    const gw = graphemeDisplayWidth(segment);
    if (curW > 0 && curW + gw > maxWidth) {
      chunks.push({ text: cur, width: curW });
      cur = segment;
      curW = gw;
    } else if (curW === 0 && gw > maxWidth) {
      // Never emit a segment wider than maxWidth (e.g. CJK char when maxWidth === 1)
      chunks.push({ text: '…', width: 1 });
      cur = '';
      curW = 0;
    } else {
      cur += segment;
      curW += gw;
    }
  }
  if (cur) chunks.push({ text: cur, width: curW });
  return chunks.length ? chunks : [{ text: '', width: 0 }];
}

/**
 * Wrap plain text into multiple lines of at most `width` cells in O(n) time.
 */
export function wrapText(text, width) {
  const clean = sanitizeText(text);
  if (width <= 0) return [''];
  if (width <= 4) return [splitTokenByWidth(clean, width)[0].text];
  const words = clean.split(/\s+/).filter(Boolean);
  const lines = [];
  let cur = '';
  let curW = 0;
  for (const w of words) {
    const ww = visibleLength(w);
    if (!cur) {
      if (ww > width) {
        const parts = splitTokenByWidth(w, width);
        for (let i = 0; i < parts.length - 1; i++) lines.push(parts[i].text);
        const last = parts[parts.length - 1];
        cur = last.text;
        curW = last.width;
      } else {
        cur = w;
        curW = ww;
      }
    } else if (curW + 1 + ww <= width) {
      cur += ' ' + w;
      curW += 1 + ww;
    } else {
      lines.push(cur);
      if (ww > width) {
        const parts = splitTokenByWidth(w, width);
        for (let i = 0; i < parts.length - 1; i++) lines.push(parts[i].text);
        const last = parts[parts.length - 1];
        cur = last.text;
        curW = last.width;
      } else {
        cur = w;
        curW = ww;
      }
    }
  }
  if (cur) lines.push(cur);
  return lines.length ? lines : [''];
}

/**
 * Render a rounded framed panel of exact dimensions (width x height) as an array of strings.
 */
export function renderBox({ title = '', rightTitle = '', width, height, content = [], focused = false }) {
  const w = Math.max(6, width);
  const h = Math.max(3, height);
  const innerW = w - 2;
  const innerH = h - 2;
  const borderCol = focused ? theme.borderFocus : theme.border;

  // Top border: ╭─ Title ──────── Right ─╮
  const leftLabel = title ? ` ${title} ` : '';
  const rightLabel = rightTitle ? ` ${rightTitle} ` : '';
  const usedLabelW = visibleLength(leftLabel) + visibleLength(rightLabel);
  const dashCount = Math.max(0, innerW - usedLabelW - (leftLabel ? 1 : 0) - (rightLabel ? 1 : 0));

  let topInner = '';
  if (leftLabel && rightLabel) {
    topInner = borderCol(BOX.h) + leftLabel + borderCol(BOX.h.repeat(dashCount)) + rightLabel + borderCol(BOX.h);
  } else if (leftLabel) {
    topInner = borderCol(BOX.h) + leftLabel + borderCol(BOX.h.repeat(Math.max(0, innerW - 1 - visibleLength(leftLabel))));
  } else {
    topInner = borderCol(BOX.h.repeat(innerW));
  }

  let topRendered = truncateVisible(topInner, innerW);
  const topRenderedW = visibleLength(topRendered);
  if (topRenderedW < innerW) {
    topRendered += borderCol(BOX.h.repeat(innerW - topRenderedW));
  }

  const out = [];
  out.push(borderCol(BOX.tl) + topRendered + borderCol(BOX.tr));

  for (let i = 0; i < innerH; i++) {
    const line = content[i] ?? '';
    out.push(borderCol(BOX.v) + padRight(line, innerW) + borderCol(BOX.v));
  }

  out.push(borderCol(BOX.bl + BOX.h.repeat(innerW) + BOX.br));
  return out;
}

/**
 * Combine two same-height string arrays side by side with a gap.
 */
export function joinHorizontal(leftLines, rightLines, gap = 1) {
  const h = Math.max(leftLines.length, rightLines.length);
  const spacer = ' '.repeat(gap);
  const out = [];
  for (let i = 0; i < h; i++) {
    out.push((leftLines[i] || '') + spacer + (rightLines[i] || ''));
  }
  return out;
}

export function statusBadge(status) {
  switch (status) {
    case 'outdated':
      return theme.warn(c.bold(`${icons.update} update`));
    case 'up-to-date':
      return theme.ok(`${icons.ok} ok`);
    case 'ahead':
      return theme.accent2(`${icons.ahead} ahead`);
    case 'needs-repair':
      return theme.err(c.bold(`${icons.error} repair`));
    case 'managed':
      return theme.info(`${icons.auto} auto`);
    case 'pinned':
      return theme.accent2(`${icons.ahead} pin`);
    case 'shim-only':
      return theme.muted(`${icons.shim} shim`);
    case 'not-installed':
      return theme.muted(`${icons.avail} avail`);
    default:
      return theme.muted('· unk');
  }
}
