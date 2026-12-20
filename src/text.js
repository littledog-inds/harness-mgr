// Pure text helpers with no UI dependencies (#483): ANSI stripping, sanitizing, display width,
// truncation, and `--ascii` folding. `ansi.js` re-exports them; core modules import from here.

let asciiTextMode = false;
// True while a TUI frame is built under ASCII icons: same folding, but one-cell `-` / `.` so the
// fixed-width TUI layouts hold (#510).
let asciiFrame = false;

/**
 * Set the explicit ASCII text mode flag. UI code calls `setAsciiMode()` in `ansi.js`.
 * @param {boolean} enabled
 * @returns {boolean}
 */
export function setAsciiTextMode(enabled) {
  asciiTextMode = enabled === true;
  return asciiTextMode;
}

// `ansi.js` supplies the icon and color preferences that decide how a truncated string ends.
// Without it there is no color preference, so a reset follows only text that carries a style.
/** @type {{ isAsciiIcons: () => boolean, asciiEllipsis?: string, asciiPathMarker?: string, isColorEnabled: (() => boolean) | null }} */
let truncateStyle = { isAsciiIcons: () => false, isColorEnabled: null };

/** @param {{ isAsciiIcons: () => boolean, asciiEllipsis?: string, asciiPathMarker?: string, isColorEnabled: () => boolean }} style */
export function setTruncateStyle(style) {
  truncateStyle = style;
}

/** A three-cell path elision is one truncation, even in an instrumented ASCII frame. */
export function asciiPathEllipsis() {
  return '..' + (truncateStyle.asciiPathMarker ?? '.');
}

/**
 * Build one TUI frame as 7-bit ASCII (#510). Folding is on only while `build` runs, so the layout
 * helpers measure the text that is printed and nothing else (clipboard, files) changes.
 *
 * @param {() => string} build
 * @returns {string}
 */
export function buildAsciiFrame(build) {
  const previous = [asciiTextMode, asciiFrame];
  asciiTextMode = true;
  asciiFrame = true;
  try {
    return asciiFold(build());
  } finally {
    [asciiTextMode, asciiFrame] = previous;
  }
}

/** @returns {boolean} `true` when the user explicitly asked for 7-bit ASCII output. */
export function isAsciiMode() {
  return asciiTextMode;
}

/** @type {Record<string, string>} */
const ASCII_FOLD_MAP = {
  '—': '--', // em dash
  '–': '-', // en dash
  '‒': '-',
  '‐': '-',
  '‑': '-',
  '−': '-', // minus sign
  '·': '|', // middle dot separator
  '…': '...',
  '≠': '!=',
  '≥': '>=',
  '≤': '<=',
  '≈': '~',
  '×': 'x',
  '→': '->',
  '←': '<-',
  '↑': '^',
  '↓': 'v',
  '↵': '<Enter>',
  '•': '*',
  '▸': '>',
  '▶': '>',
  '▾': 'v',
  '◀': '<',
  '●': '+',
  '○': 'o',
  '■': '#',
  '□': '.',
  '█': '#',
  '░': '.',
  '▒': ':',
  '▓': '#',
  '▲': '^',
  '▼': 'v',
  '◆': '#',
  '◇': '~',
  '★': '*',
  '☆': '*',
  '✓': '+',
  '✔': '+',
  '✗': 'x',
  '✘': 'x',
  '⊘': 'x',
  '⚠': '!',
  'ℹ': 'i',
  '‘': "'",
  '’': "'",
  '“': '"',
  '”': '"',
  ' ': ' ',
  '️': '', // emoji variation selector
};

const BOX_VERTICAL_RE = /[│┃┆┇┊┋║╵╷╹╻]/;

const BOX_HORIZONTAL_RE = /[─━┄┅┈┉═╴╶╸╺╼╾]/;

/**
 * @param {string} ch
 * @returns {string}
 */
function foldAsciiChar(ch) {
  if (asciiFrame && ch === '—') return '-';
  const mapped = ASCII_FOLD_MAP[ch];
  if (mapped !== undefined) return mapped;
  const code = ch.charCodeAt(0);
  if (code >= 0x2500 && code <= 0x257f) {
    if (BOX_VERTICAL_RE.test(ch)) return '|';
    if (BOX_HORIZONTAL_RE.test(ch)) return '-';
    return '+';
  }
  if (code >= 0x2800 && code <= 0x28ff) return '*'; // braille spinner frames
  return ch;
}

// Zero-width "print this glyph verbatim" marker: an SGR sequence no terminal acts on, so
// `stripAnsi()` / `visibleLength()` ignore it and `truncateVisible()` keeps it attached to its
// glyph. The marker protects ONE glyph, so a span that layout truncates stays protected (#331).
const ASCII_VERBATIM_MARK = '\x1b[9999m';

const ASCII_VERBATIM_MARK_RE = /\x1b\[9999m/g;

// An optional verbatim marker, a glyph, any SGR codes that close its styling (never the next
// glyph's marker), then the padding that follows it.
const ASCII_FOLD_RE = /(\x1b\[9999m)?([^\x00-\x7f])((?:(?!\x1b\[9999m)\x1b\[[0-9;]*m)*)( *)/g;

/**
 * Transliterate hm's own typographic, icon, and box-drawing glyphs to 7-bit ASCII
 * (`—` -> `--`, `·` -> `|`, `…` -> `...`, `≠` -> `!=`, `≥` -> `>=`, ...).
 * Characters with no mapping (for example non-Latin file names) pass through unchanged.
 *
 * A replacement wider than its glyph borrows the extra cells from trailing padding
 * (always leaving one space), so padded table columns stay aligned.
 *
 * @param {unknown} str
 * @returns {string}
 */
export function asciiFold(str) {
  return foldAsciiText(String(str ?? ''), true);
}

/**
 * @param {string} text
 * @param {boolean} final `true` for text that is printed now (verbatim markers are removed);
 *   `false` for text that layout helpers or the output filter fold again (markers are kept, so
 *   a second pass never folds a protected glyph).
 * @returns {string}
 */
function foldAsciiText(text, final) {
  // Fast path: already 7-bit ASCII (a truncated span can leave a marker with no glyph).
  if (!/[^\x00-\x7f]/.test(text)) {
    return final && text.includes(ASCII_VERBATIM_MARK) ? text.replace(ASCII_VERBATIM_MARK_RE, '') : text;
  }
  if (!text.includes('\x1b]8;')) return foldAsciiDisplay(text, final);
  // Split out complete OSC-8 hyperlink escapes FIRST (odd indices): the destination URL is data,
  // never display text, and a registered literal inside it must not break the escape apart.
  return text
    .split(OSC8_SEQ_SPLIT_RE)
    .map((part, i) => (i % 2 === 1 ? part : foldAsciiDisplay(part, final)))
    .join('');
}

/**
 * Put a verbatim marker before every glyph that `asciiFold()` would otherwise replace.
 * @param {string} text
 * @returns {string}
 */
function markAsciiVerbatim(text) {
  return text
    .replace(ASCII_VERBATIM_MARK_RE, '')
    .replace(/[^\x00-\x7f]/g, (ch) => (foldAsciiChar(ch) === ch ? ch : ASCII_VERBATIM_MARK + ch));
}

/**
 * Mark user data (a shell-quoted command, a file content line, a path) that explicit ASCII text
 * mode must print character for character: `asciiFold()`, the layout helpers, and the
 * stdout/stderr filter leave every marked glyph alone, also after truncation.
 * Outside ASCII text mode the input string is returned unchanged.
 *
 * Apply it AFTER `sanitizeText()` / `cleanSingleLine()`: both remove the marker.
 *
 * @param {unknown} str
 * @returns {string}
 */
export function asciiVerbatim(str) {
  const text = String(str ?? '');
  return asciiTextMode && /[^\x00-\x7f]/.test(text) ? markAsciiVerbatim(text) : text;
}

/**
 * Mark the data inside a prose line as verbatim and leave the prose itself foldable: every
 * `code span` (a command) and each listed literal (a path, a command label).
 * Outside ASCII text mode the input string is returned unchanged.
 *
 * Apply it AFTER `sanitizeText()` / `cleanSingleLine()`: both remove the marker.
 *
 * @param {unknown} str
 * @param {Array<string | null | undefined>} [literals]
 * @returns {string}
 */
export function asciiVerbatimData(str, literals = []) {
  const text = String(str ?? '');
  if (!asciiTextMode || !/[^\x00-\x7f]/.test(text)) return text;
  const alternatives = [...new Set(literals.filter((v) => typeof v === 'string' && /[^\x00-\x7f]/.test(v)))]
    .sort((a, b) => b.length - a.length)
    .map((v) => String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const markSpans = (/** @type {string} */ part) => part.replace(/`[^`]*`/g, (match) => markAsciiVerbatim(match));
  if (alternatives.length === 0) return markSpans(text);
  // Take the literals out FIRST: a backtick inside a path must neither end a code span early nor
  // open a false one, or the rest of that path (or a later command) is folded.
  const found = [];
  const skeleton = text.replace(/\0/g, '').replace(new RegExp(alternatives.join('|'), 'g'), (match) => {
    found.push(markAsciiVerbatim(match));
    return '\0';
  });
  let next = 0;
  return markSpans(skeleton).replace(/\0/g, () => found[next++]);
}

/**
 * Text for a direct write to `stream`: final ASCII text (folded, markers removed) when ASCII text
 * mode is active and `stream` has no output filter; otherwise the input string unchanged, because
 * the installed filter finalizes it.
 *
 * @param {unknown} stream
 * @param {string} text
 * @returns {string}
 */
export function asciiFinalFor(stream, text) {
  const filtered = stream !== null && typeof stream === 'object' && asciiFilteredStreams.has(stream);
  return asciiTextMode && !filtered ? asciiFold(text) : text;
}

/**
 * `sanitizeText()` that keeps `asciiVerbatim()` markers while explicit ASCII text mode is active,
 * so wrap helpers can sanitize marked user data without losing its protection.
 *
 * @param {unknown} str
 * @returns {string}
 */
export function sanitizeTextKeepVerbatim(str) {
  const text = String(str ?? '');
  if (!asciiTextMode || !text.includes(ASCII_VERBATIM_MARK)) return sanitizeText(text);
  return text.split(ASCII_VERBATIM_MARK).map(sanitizeText).join(ASCII_VERBATIM_MARK);
}

/**
 * Split text into wrap cells: one grapheme each, with its display width. A verbatim marker is
 * zero-width and stays attached to the glyph it protects, so a wrap never splits the marker
 * or separates it from its glyph (#331).
 *
 * @param {unknown} str
 * @returns {Array<{ text: string, width: number }>}
 */
export function segmentWrapCells(str) {
  const cells = [];
  const parts = String(str ?? '').split(ASCII_VERBATIM_MARK);
  // Segment the unmarked text, so a marker inside a cluster (`❤` + marked VS16) never splits it.
  const marks = [];
  let offset = 0;
  for (let i = 0; i < parts.length - 1; i++) {
    offset += parts[i].length;
    marks.push(offset);
  }
  let pos = 0;
  let next = 0;
  for (const seg of segmentGraphemes(parts.join(''))) {
    const end = pos + seg.length;
    let text = '';
    let from = 0;
    // A marker at the very end of the text protects no glyph and is dropped.
    while (next < marks.length && marks[next] < end) {
      const at = marks[next++] - pos;
      text += seg.slice(from, at) + ASCII_VERBATIM_MARK;
      from = at;
    }
    cells.push({ text: text + seg.slice(from), width: graphemeDisplayWidth(seg) });
    pos = end;
  }
  return cells;
}

/**
 * @param {string} text
 * @param {boolean} final
 * @returns {string}
 */
function foldAsciiDisplay(text, final) {
  if (!asciiLiteralRe) return foldAsciiSpan(text, final);
  // Odd indices are the protected literals captured by the split group.
  return text
    .split(asciiLiteralRe)
    .map((part, i) => (i % 2 === 1 ? (final ? part : markAsciiVerbatim(part)) : foldAsciiSpan(part, final)))
    .join('');
}

const OSC8_SEQ_SPLIT_RE = /(\x1b\]8;[^\x07\x1b]*(?:\x07|\x1b\\))/;

/**
 * @param {string} text
 * @param {boolean} final
 * @returns {string}
 */
function foldAsciiSpan(text, final) {
  const folded = text.replace(ASCII_FOLD_RE, (_match, mark, ch, sgr, pad) => {
    if (mark) return (final ? '' : mark) + ch + sgr + pad;
    const folded = foldAsciiChar(ch);
    const extra = folded === ch ? 0 : Math.max(0, folded.length - 1);
    const borrow = pad.length >= 2 ? Math.min(extra, pad.length - 1) : 0;
    return folded + sgr + pad.slice(borrow);
  });
  return final ? folded.replace(ASCII_VERBATIM_MARK_RE, '') : folded;
}

/** @type {RegExp | null} */
let asciiLiteralRe = null;

/**
 * Register literal user data (for example the `HM_CONFIG_DIR` path) that `asciiFold()` must
 * print verbatim: folding `—` inside a real path would name a directory that does not exist.
 * Replaces any earlier registration; ASCII-only and empty values are ignored.
 *
 * @param {Array<string | null | undefined>} [values]
 * @returns {number} number of protected literals
 */
export function setAsciiLiterals(values = []) {
  const literals = [
    ...new Set(values.filter((v) => typeof v === 'string' && /[^\x00-\x7f]/.test(v)).map((v) => String(v))),
  ].sort((a, b) => b.length - a.length);
  asciiLiteralRe = literals.length
    ? new RegExp(`(${literals.map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`)
    : null;
  return literals.length;
}

/**
 * `asciiFold()` only while explicit ASCII text mode is active; otherwise the input string unchanged.
 * Width-computing helpers call this first so truncation, padding, and wrapping measure the
 * text that is actually printed.
 *
 * @param {string} str
 * @returns {string}
 */
export function asciiSafe(str) {
  return asciiTextMode ? foldAsciiText(String(str ?? ''), false) : str;
}

const asciiFilteredStreams = new WeakSet();

/**
 * Route every string chunk written to the given streams through `asciiFold()`.
 * Single choke point that keeps `--ascii` output 7-bit clean even for text that
 * originates in shared modules, catalog data, or third-party messages (#331).
 * Idempotent per stream; Buffer chunks pass through untouched.
 *
 * @param {Array<{ write: Function } | null | undefined>} [streams]
 */
export function installAsciiOutputFilter(streams = [process.stdout, process.stderr]) {
  for (const stream of streams) {
    if (!stream || typeof stream.write !== 'function' || asciiFilteredStreams.has(stream)) continue;
    asciiFilteredStreams.add(stream);
    const originalWrite = stream.write;
    stream.write = function asciiFilteredWrite(chunk, ...rest) {
      return originalWrite.call(this, typeof chunk === 'string' && asciiTextMode ? asciiFold(chunk) : chunk, ...rest);
    };
  }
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

export function stripAnsi(str) {
  return String(str ?? '').replace(ANSI_SGR_OR_OSC8_RE, '');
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
  const raw = asciiSafe(String(str ?? '').replace(/\t/g, '  '));
  if (maxWidth <= 0) return '';
  if (visibleLength(raw) <= maxWidth) return raw;

  // Segment the ANSI-stripped visible text ONCE so ANSI SGR/OSC-8 codes inside a grapheme
  // cluster (e.g. between ZWJ emoji code points) never split the grapheme on truncation.
  const ansiRe = /\x1b(?:\[[0-9;]*m|\]8;[^\x07\x1b]*(?:\x07|\x1b\\))/g;
  const plain = stripAnsi(raw);
  // `--ascii` folds to a 3-cell `...` (#331); the ASCII icon preference keeps a 1-cell `.` so TUI layouts hold (#262)
  const ellipsis = asciiTextMode && !asciiFrame ? (maxWidth >= 4 ? '...' : '.') : truncateStyle.isAsciiIcons() ? (truncateStyle.asciiEllipsis ?? '.') : '…';
  const limit = Math.max(0, maxWidth - ellipsis.length);
  // Standalone (no color preference): reset only when the kept text carries a style code.
  const suffix = (kept) =>
    ellipsis + ((truncateStyle.isColorEnabled?.() ?? /\x1b\[[0-9;]*m/.test(kept)) ? '\x1b[0m' : '');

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
      return out + (inOsc8 ? '\x1b]8;;\x07' : '') + suffix(out);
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

export function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let val = n;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(1)} ${units[idx]}`;
}
