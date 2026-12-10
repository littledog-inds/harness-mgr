// Truecolor-aware TUI styling, semantic theme tokens, box-drawing primitives, and text layout helpers
// Follows tui-design system: NO_COLOR precedence, transparent base, selectable truecolor/ANSI-16 themes, shape+label status.

import { THEMES, DEFAULT_THEME_ID, getThemeById } from './themes.js';

const ENV_TRUECOLOR =
  process.env.COLORTERM === 'truecolor' ||
  process.env.COLORTERM === '24bit' ||
  Boolean(process.env.WT_SESSION) ||
  process.platform === 'win32';

/** @type {boolean | null} */
let stdoutColorOverride = null;
/** @type {boolean | null} */
let stderrColorOverride = null;

/**
 * @param {Record<string, string | undefined>} [env]
 * @returns {boolean}
 */
function hasEnvNoColor(env = process.env) {
  return Boolean(
    (env?.NO_COLOR && String(env.NO_COLOR).length > 0) ||
    (env?.HM_NO_COLOR && String(env.HM_NO_COLOR).length > 0)
  );
}

/**
 * @param {Set<string> | string[] | Record<string, unknown> | null | undefined} flags
 * @param {string} flagName
 * @param {string} propKey
 * @returns {boolean}
 */
function hasPolicyFlag(flags, flagName, propKey) {
  if (!flags) return false;
  if (flags instanceof Set) return flags.has(flagName);
  if (Array.isArray(flags)) return flags.includes(flagName);
  if (typeof flags === 'object') {
    if (typeof (/** @type {{ has?: unknown }} */ (flags)).has === 'function') {
      return Boolean((/** @type {{ has: (name: string) => unknown }} */ (flags)).has(flagName));
    }
    return Boolean((/** @type {Record<string, unknown>} */ (flags))[propKey]);
  }
  return false;
}

/**
 * Inspect whether CLI flags or environment variables lock ANSI color on or off
 * (taking precedence over saved `config.noColor` and stream TTY state).
 *
 * @param {{
 *   flags?: Set<string> | string[] | { json?: boolean, plain?: boolean, noColor?: boolean, color?: boolean } | null,
 *   env?: Record<string, string | undefined>,
 * }} [options]
 * @returns {{ locked: boolean, enabled: boolean | null, source: string | null }}
 */
export function getColorPolicyOverrideReason({ flags = null, env = process.env } = {}) {
  if (hasPolicyFlag(flags, '--json', 'json')) {
    return { locked: true, enabled: false, source: '--json' };
  }
  if (hasPolicyFlag(flags, '--plain', 'plain')) {
    return { locked: true, enabled: false, source: '--plain' };
  }
  if (hasPolicyFlag(flags, '--no-color', 'noColor')) {
    return { locked: true, enabled: false, source: '--no-color' };
  }
  if (env?.NO_COLOR && String(env.NO_COLOR).length > 0) {
    return { locked: true, enabled: false, source: 'NO_COLOR' };
  }
  if (env?.HM_NO_COLOR && String(env.HM_NO_COLOR).length > 0) {
    return { locked: true, enabled: false, source: 'HM_NO_COLOR' };
  }
  const term = String(env?.TERM ?? '').trim().toLowerCase();
  if (term === 'dumb') {
    return { locked: true, enabled: false, source: 'TERM=dumb' };
  }
  if (hasPolicyFlag(flags, '--color', 'color')) {
    return { locked: true, enabled: true, source: '--color' };
  }
  const forceRaw = env?.FORCE_COLOR === undefined || env?.FORCE_COLOR === null ? '' : String(env.FORCE_COLOR).trim();
  if (forceRaw.length > 0 && forceRaw !== '0') {
    return { locked: true, enabled: true, source: 'FORCE_COLOR' };
  }
  return { locked: false, enabled: null, source: null };
}

/**
 * Resolve per-stream ANSI color enablement (`stdout` vs `stderr`) following explicit
 * precedence (highest -> lowest):
 *   1. `--json` or `--plain` -> off on both streams
 *   2. `--no-color` -> off on both streams
 *   3. Non-empty `NO_COLOR`, non-empty `HM_NO_COLOR`, or `TERM=dumb` -> off on both streams
 *   4. `--color` or non-zero `FORCE_COLOR` -> on on both streams
 *   5. Saved config `configNoColor === true` -> off on both streams
 *   6. Per-stream TTY check (`stdout.isTTY` vs `stderr.isTTY` evaluated independently)
 *
 * @param {{
 *   flags?: Set<string> | string[] | { json?: boolean, plain?: boolean, noColor?: boolean, color?: boolean } | null,
 *   env?: Record<string, string | undefined>,
 *   stdout?: { isTTY?: boolean } | null,
 *   stderr?: { isTTY?: boolean } | null,
 *   configNoColor?: boolean,
 * }} [options]
 * @returns {{ stdout: boolean, stderr: boolean }}
 */
export function resolveStreamColorPolicy({
  flags = null,
  env = process.env,
  stdout = process.stdout,
  stderr = process.stderr,
  configNoColor = false,
} = {}) {
  // 1. Machine-readable output modes always suppress ANSI escapes
  if (hasPolicyFlag(flags, '--json', 'json') || hasPolicyFlag(flags, '--plain', 'plain')) {
    return { stdout: false, stderr: false };
  }

  // 2. Explicit CLI opt-out
  if (hasPolicyFlag(flags, '--no-color', 'noColor')) {
    return { stdout: false, stderr: false };
  }

  // 3. Environment opt-out (NO_COLOR, HM_NO_COLOR, TERM=dumb)
  const term = String(env?.TERM ?? '').trim().toLowerCase();
  if (hasEnvNoColor(env) || term === 'dumb') {
    return { stdout: false, stderr: false };
  }

  // 4. Explicit opt-in (--color or non-zero FORCE_COLOR)
  const forceRaw = env?.FORCE_COLOR === undefined || env?.FORCE_COLOR === null ? '' : String(env.FORCE_COLOR).trim();
  const hasForceColor = forceRaw.length > 0 && forceRaw !== '0';
  if (hasPolicyFlag(flags, '--color', 'color') || hasForceColor) {
    return { stdout: true, stderr: true };
  }

  // 5. Saved config No-Color Mode (applies when no CLI/env override above forced color on)
  if (configNoColor === true) {
    return { stdout: false, stderr: false };
  }

  // 6. Per-stream TTY check
  return {
    stdout: Boolean(stdout?.isTTY),
    stderr: Boolean(stderr?.isTTY),
  };
}

export function isColorEnabled() {
  if (stdoutColorOverride !== null) return stdoutColorOverride;
  return !hasEnvNoColor();
}

export function isStderrColorEnabled() {
  if (stderrColorOverride !== null) return stderrColorOverride;
  return !hasEnvNoColor();
}

/**
 * @param {'stdout' | 'stderr'} [streamName]
 * @returns {boolean}
 */
export function isStreamColorEnabled(streamName = 'stdout') {
  return streamName === 'stderr' ? isStderrColorEnabled() : isColorEnabled();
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

/**
 * @param {() => boolean} isEnabledFn
 */
function createColorHelpers(isEnabledFn) {
  const isTruecolorFn = () => isEnabledFn() && ENV_TRUECOLOR;
  const wrapFn = (open, close = '\x1b[0m') => (s) => (!isEnabledFn() ? String(s) : `${open}${s}${close}`);
  const fgColorFn = (r, g, b, ansiOpen) => (s) => {
    if (!isEnabledFn()) return String(s);
    if (isTruecolorFn()) return `\x1b[38;2;${r};${g};${b}m${s}\x1b[39m`;
    return `${ansiOpen}${s}\x1b[39m`;
  };

  return {
    get reset() {
      return isEnabledFn() ? '\x1b[0m' : '';
    },
    bold: wrapFn('\x1b[1m', '\x1b[22m'),
    dim: wrapFn('\x1b[2m', '\x1b[22m'),
    underline: wrapFn('\x1b[4m', '\x1b[24m'),
    red: fgColorFn(224, 108, 117, '\x1b[31m'),
    green: fgColorFn(126, 198, 153, '\x1b[32m'),
    yellow: fgColorFn(229, 169, 60, '\x1b[33m'),
    blue: fgColorFn(124, 167, 217, '\x1b[34m'),
    magenta: fgColorFn(198, 138, 180, '\x1b[35m'),
    cyan: fgColorFn(124, 185, 194, '\x1b[36m'),
    white: fgColorFn(226, 230, 238, '\x1b[37m'),
    gray: fgColorFn(116, 124, 138, '\x1b[90m'),
    inverse: wrapFn('\x1b[7m', '\x1b[27m'),
  };
}

// Legacy-compatible styling helpers (stdout-gated `c`, stderr-gated `cErr`)
export const c = createColorHelpers(isColorEnabled);
export const cErr = createColorHelpers(isStderrColorEnabled);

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
  const next = enabled === null || enabled === undefined ? null : Boolean(enabled);
  stdoutColorOverride = next;
  stderrColorOverride = next;
  Object.assign(theme, buildThemeTokens(currentThemeSpec));
  return isColorEnabled();
}

/**
 * Enable, disable, or reset (`null`) ANSI color for a single output stream without mutating the other.
 *
 * @param {'stdout' | 'stderr'} streamName
 * @param {boolean | null | undefined} enabled
 * @returns {boolean}
 */
export function setStreamColorEnabled(streamName, enabled) {
  const next = enabled === null || enabled === undefined ? null : Boolean(enabled);
  if (streamName === 'stderr') {
    stderrColorOverride = next;
    return isStderrColorEnabled();
  }
  stdoutColorOverride = next;
  Object.assign(theme, buildThemeTokens(currentThemeSpec));
  return isColorEnabled();
}

/**
 * Apply a per-stream color policy (`{ stdout, stderr }`) to both streams atomically.
 * Passing `null`/`undefined` resets both streams back to environment fallback.
 *
 * @param {{ stdout?: boolean | null, stderr?: boolean | null } | null | undefined} policy
 * @returns {{ stdout: boolean, stderr: boolean }}
 */
export function setColorPolicy(policy) {
  if (!policy || typeof policy !== 'object') {
    setColorEnabled(null);
    return { stdout: isColorEnabled(), stderr: isStderrColorEnabled() };
  }
  if ('stdout' in policy) {
    stdoutColorOverride = policy.stdout === null || policy.stdout === undefined ? null : Boolean(policy.stdout);
  }
  if ('stderr' in policy) {
    stderrColorOverride = policy.stderr === null || policy.stderr === undefined ? null : Boolean(policy.stderr);
  }
  Object.assign(theme, buildThemeTokens(currentThemeSpec));
  return { stdout: isColorEnabled(), stderr: isStderrColorEnabled() };
}

export function resolveThemeSelection({
  cliTheme = null,
  envTheme = null,
  configTheme = DEFAULT_THEME_ID,
  themes = THEMES,
} = {}) {
  const pool = Array.isArray(themes) && themes.length > 0 ? themes : THEMES;
  const findById = (rawId) => {
    if (typeof rawId !== 'string') return null;
    const norm = rawId.trim().toLowerCase();
    if (!norm) return null;
    return pool.find((t) => t.id === norm) || null;
  };
  const fallbackTheme = findById(configTheme) || pool[0] || getThemeById(DEFAULT_THEME_ID);

  if (typeof cliTheme === 'string' && cliTheme.trim()) {
    const matched = findById(cliTheme);
    if (matched) {
      return { theme: matched, source: '--theme', warning: null };
    }
  }

  if (typeof envTheme === 'string' && envTheme.trim()) {
    const matched = findById(envTheme);
    if (matched) {
      return { theme: matched, source: 'HM_THEME', warning: null };
    }
    const safeVal = sanitizeText(envTheme)
      .replace(/[\u0080-\u009f]/g, '')
      .replace(/[\r\n]+/g, ' ')
      .trim();
    return {
      theme: fallbackTheme,
      source: null,
      warning: `Ignoring unknown HM_THEME "${safeVal}"; using saved theme "${fallbackTheme.id}".`,
    };
  }

  return { theme: fallbackTheme, source: null, warning: null };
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
  const glyph = getIconMode() === 'ascii' ? '#' : '■';
  if (spec.ansiOnly || !spec.palette || !hasTruecolor()) {
    return `${ansi16.yellow(glyph)}${ansi16.cyan(glyph)}${ansi16.green(glyph)}${ansi16.red(glyph)}${ansi16.blue(glyph)}`;
  }
  const p = spec.palette;
  return [p.accent, p.accent2, p.ok, p.warn, p.err].map((rgb) => fgTuple(rgb)(glyph)).join('');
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

// ── Explicit ASCII text mode (#331) ──────────────────────────────────────────
// `icons`/`BOX` cover icon + border glyphs; `SYM` covers the typographic glyphs used in
// prose and separators. ASCII text mode is enabled only on an explicit request
// (`--ascii`, `HM_ICONS=ascii`, or `hm config icons ascii`) so default piped output is unchanged.

const SYM_UNICODE = {
  dash: '—',
  dot: '·',
  ellipsis: '…',
  neq: '≠',
  gte: '≥',
  lte: '≤',
  arrow: '→',
  bullet: '•',
  times: '×',
};

const SYM_ASCII = {
  dash: '--',
  dot: '|',
  ellipsis: '...',
  neq: '!=',
  gte: '>=',
  lte: '<=',
  arrow: '->',
  bullet: '*',
  times: 'x',
};

/** Typographic symbols that follow ASCII text mode (mutated in place like `icons` / `BOX`). */
export const SYM = { ...SYM_UNICODE };

let asciiTextMode = false;

/**
 * Enable or disable explicit ASCII text mode and swap `SYM` accordingly.
 * @param {boolean} enabled
 * @returns {boolean}
 */
export function setAsciiMode(enabled) {
  asciiTextMode = enabled === true;
  Object.assign(SYM, asciiTextMode ? SYM_ASCII : SYM_UNICODE);
  return asciiTextMode;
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
 * Shared ASCII-aware UI chrome glyphs for modals, footers, headers, and indicators.
 * Guarantees 7-bit printable ASCII when `--ascii` icon mode is active.
 */
export function getUiGlyphs(isAscii = currentIconMode === 'ascii') {
  if (isAscii) {
    return {
      isAscii: true,
      sep: '|',
      dash: '-',
      ellipsis: '...',
      truncEllipsis: '.',
      arrowR: '->',
      arrowL: '<-',
      arrowsUD: '^v',
      arrowsLR: '<>',
      cursor: '_',
      bullet: '*',
      swatch: '#',
      barFill: '#',
      barEmpty: '-',
      times: 'x',
      plusMinus: '+/-',
      left: '<',
      right: '>',
    };
  }
  return {
    isAscii: false,
    sep: '·',
    dash: '—',
    ellipsis: '…',
    truncEllipsis: '…',
    arrowR: '→',
    arrowL: '←',
    arrowsUD: '↑↓',
    arrowsLR: '←→',
    cursor: '▌',
    bullet: '●',
    swatch: '■',
    barFill: '█',
    barEmpty: '░',
    times: '×',
    plusMinus: '±',
    left: '◂',
    right: '▸',
  };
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

export const OSC_PROGRESS_CLEAR = '\x1b]9;4;0\x07';
export const OSC_TITLE_RESET = '\x1b]0;\x07';
export const OSC_TITLE_SAVE = '\x1b[22;0t';
export const OSC_TITLE_RESTORE = '\x1b[23;0t';

const OSC_PROGRESS_CODES = {
  clear: 0,
  normal: 1,
  error: 2,
  indeterminate: 3,
  paused: 4,
};

/**
 * Return true when `env.CI` indicates a CI environment.
 * Explicitly treats unset, empty/whitespace, `'0'`, and `'false'` (case-insensitive) as NOT CI.
 *
 * @param {Record<string, string | undefined> | null | undefined} [env]
 * @returns {boolean}
 */
export function isCiEnv(env = process.env) {
  const raw = env?.CI;
  if (raw === undefined || raw === null) return false;
  const norm = String(raw).trim().toLowerCase();
  if (!norm || norm === '0' || norm === 'false') return false;
  return true;
}

/**
 * Determine whether terminal OSC escape sequences (e.g., OSC 0 tab title)
 * should be emitted in the current environment.
 */
export function shouldEmitTerminalOsc(opts = {}) {
  const isTTY = opts?.isTTY ?? Boolean(process.stdout?.isTTY);
  if (!isTTY) return false;
  const env = opts?.env ?? process.env;
  const term = String(opts?.term ?? env?.TERM ?? '').trim().toLowerCase();
  if (term === 'dumb') return false;
  if (isCiEnv(env)) return false;
  return true;
}

/**
 * Inspect whether environment gates (`TERM=dumb`, `CI`, or `HM_OSC_PROGRESS`) lock OSC 9;4
 * taskbar progress on or off for this session (taking precedence over saved `config.oscProgress`).
 *
 * @param {{ env?: Record<string, string | undefined>, term?: string }} [opts]
 * @returns {{ locked: boolean, enabled: boolean | null, source: string | null, rawValue: string | null }}
 */
export function getOscProgressOverrideReason(opts = {}) {
  const env = opts?.env ?? process.env;
  const term = String(opts?.term ?? env?.TERM ?? '').trim().toLowerCase();
  if (term === 'dumb') {
    return { locked: true, enabled: false, source: 'TERM=dumb', rawValue: 'dumb' };
  }
  if (isCiEnv(env)) {
    return { locked: true, enabled: false, source: 'CI', rawValue: String(env.CI).trim() };
  }
  const override = env?.HM_OSC_PROGRESS;
  const trimmed = override === undefined || override === null ? '' : String(override).trim();
  const norm = trimmed.toLowerCase();
  if (norm !== '') {
    const enabled = norm !== '0' && norm !== 'false' && norm !== 'off';
    return { locked: true, enabled, source: 'HM_OSC_PROGRESS', rawValue: trimmed };
  }
  return { locked: false, enabled: null, source: null, rawValue: null };
}

const OSC_PROGRESS_TERM_PROGRAMS = new Set([
  'ghostty',
  'wezterm',
  'vscode',
  'mintty',
  'tabby',
  'hyper',
  'rio',
]);

let oscProgressConfigEnabled = true;

/**
 * Set or reset (`null`/`undefined` -> `true`) the config-level OSC 9;4 taskbar progress preference.
 * Environment override (`HM_OSC_PROGRESS`) always takes precedence over this setting.
 *
 * @param {boolean | null | undefined} enabled
 * @returns {boolean}
 */
export function setOscProgressEnabled(enabled) {
  oscProgressConfigEnabled = enabled === null || enabled === undefined ? true : Boolean(enabled);
  return oscProgressConfigEnabled;
}

/**
 * Return the current config-level OSC 9;4 taskbar progress preference (default `true`).
 *
 * @returns {boolean}
 */
export function isOscProgressConfigEnabled() {
  return oscProgressConfigEnabled;
}

/**
 * Determine whether OSC 9;4 taskbar/tab progress should be emitted.
 * Gated separately from general OSC 0 title support so terminals that treat OSC 9 as
 * desktop notifications (e.g., older iTerm2) are never spammed with "4;3" / "4;0" alerts.
 * Precedence: TTY/dumb/CI gate -> `HM_OSC_PROGRESS` env -> config `oscProgress` -> terminal capability.
 */
export function shouldEmitOscProgress(opts = {}) {
  if (!shouldEmitTerminalOsc(opts)) return false;
  const env = opts?.env ?? process.env;
  const override = env?.HM_OSC_PROGRESS;
  const norm = override === undefined || override === null ? '' : String(override).trim().toLowerCase();
  if (norm !== '') {
    return norm !== '0' && norm !== 'false' && norm !== 'off';
  }
  const configEnabled =
    typeof opts?.oscProgress === 'boolean'
      ? opts.oscProgress
      : typeof opts?.configEnabled === 'boolean'
        ? opts.configEnabled
        : oscProgressConfigEnabled;
  if (!configEnabled) return false;
  if (env?.WT_SESSION || env?.ConEmuPID) return true;
  const termProg = String(env?.TERM_PROGRAM ?? '').trim().toLowerCase();
  if (OSC_PROGRESS_TERM_PROGRAMS.has(termProg)) return true;
  const term = String(opts?.term ?? env?.TERM ?? '').trim().toLowerCase();
  if (term.includes('ghostty') || term.includes('wezterm')) return true;
  return false;
}

/**
 * Convenience wrapper for checking OSC 9;4 taskbar progress support.
 * Accepts either `(env, isTTY)` or an options object `{ env, isTTY, term, oscProgress }`.
 *
 * @param {Record<string, string | undefined> | { env?: Record<string, string | undefined>, isTTY?: boolean, term?: string, oscProgress?: boolean, configEnabled?: boolean }} [envOrOpts]
 * @param {boolean} [isTTY]
 * @returns {boolean}
 */
export function supportsOscProgress(envOrOpts = process.env, isTTY) {
  if (
    isTTY === undefined &&
    envOrOpts &&
    typeof envOrOpts === 'object' &&
    ('isTTY' in envOrOpts || 'env' in envOrOpts || 'term' in envOrOpts || 'oscProgress' in envOrOpts || 'configEnabled' in envOrOpts)
  ) {
    return shouldEmitOscProgress(envOrOpts);
  }
  return shouldEmitOscProgress({
    env: /** @type {Record<string, string | undefined>} */ (envOrOpts),
    isTTY: isTTY !== undefined ? Boolean(isTTY) : Boolean(process.stdout?.isTTY),
  });
}

/**
 * Clear any active OSC 9;4 taskbar progress bar by writing `\x1b]9;4;0\x07` to the given TTY stream.
 *
 * @param {{ write?: (chunk: string) => unknown, isTTY?: boolean } | null} [stream]
 * @param {{ force?: boolean }} [opts]
 * @returns {string}
 */
export function clearOscProgress(stream = process.stdout, opts = {}) {
  if (!stream || typeof stream.write !== 'function') return '';
  if (!opts?.force && !stream.isTTY) return '';
  stream.write(OSC_PROGRESS_CLEAR);
  return OSC_PROGRESS_CLEAR;
}

/**
 * Format an OSC 9;4 native taskbar progress indicator sequence.
 * Always emits clear (\x1b]9;4;0\x07) even under reducedMotion so stuck progress is cleared.
 */
export function formatOscProgress(state, percent = 0, opts = {}) {
  if (opts?.enabled === false) return '';
  if (!Object.prototype.hasOwnProperty.call(OSC_PROGRESS_CODES, state)) return '';
  const code = OSC_PROGRESS_CODES[state];
  if (state === 'clear') return OSC_PROGRESS_CLEAR;
  if (state === 'indeterminate') {
    return opts?.reducedMotion ? '' : '\x1b]9;4;3\x07';
  }
  const pct = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
  return `\x1b]9;4;${code};${pct}\x07`;
}

/**
 * Format an OSC 0 terminal window/tab title sequence with strict control-char & escape sanitization.
 */
export function formatOscTitle(title, opts = {}) {
  if (opts?.enabled === false) return '';
  if (title === null || title === undefined || title === '') return OSC_TITLE_RESET;
  let safe = sanitizeText(title)
    .replace(OSC8_CTRL_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (safe.length > 96) {
    let cut = 96;
    const lastCode = safe.charCodeAt(cut - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      cut -= 1;
    }
    safe = safe.slice(0, cut).trimEnd();
  }
  return `\x1b]0;${safe}\x07`;
}

/**
 * Format an OSC-8 terminal hyperlink safely for http(s) URLs.
 * Strips control characters from both label and URL; falls back to plain sanitized label
 * when disabled, non-TTY (by default), or when the URL is not a valid http(s) URL.
 */
export function formatOsc8Link(label, url, options = {}) {
  const cleanLabel = sanitizeText(label).replace(OSC8_CTRL_RE, '');
  // A URL shown as its own label is user data: `--ascii` must print it exactly (#331).
  const safeLabel = label === url ? asciiVerbatim(cleanLabel) : cleanLabel;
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
  const raw = asciiSafe(String(str ?? '').replace(/\t/g, '  '));
  if (maxWidth <= 0) return '';
  if (visibleLength(raw) <= maxWidth) return raw;

  // Segment the ANSI-stripped visible text ONCE so ANSI SGR/OSC-8 codes inside a grapheme
  // cluster (e.g. between ZWJ emoji code points) never split the grapheme on truncation.
  const ansiRe = /\x1b(?:\[[0-9;]*m|\]8;[^\x07\x1b]*(?:\x07|\x1b\\))/g;
  const plain = stripAnsi(raw);
  // `--ascii` folds to a 3-cell `...` (#331); the ASCII icon preference keeps a 1-cell `.` so TUI layouts hold (#262)
  const ellipsis = asciiTextMode ? (maxWidth >= 4 ? '...' : '.') : currentIconMode === 'ascii' ? '.' : '…';
  const limit = Math.max(0, maxWidth - ellipsis.length);
  const suffix = ellipsis + (isColorEnabled() ? '\x1b[0m' : '');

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
  const s = asciiSafe(String(str ?? '').replace(/\t/g, '  '));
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
 * Fit table cells and their one-cell gutters into the available terminal columns.
 * @param {number} available
 * @param {number[]} preferredWidths A zero width hides that column.
 */
export function createTableRowFormatter(available, preferredWidths) {
  const widths = [...preferredWidths];
  const gutters = Math.max(0, widths.filter(width => width > 0).length - 1);
  let excess = widths.reduce((sum, width) => sum + width, 0) + gutters - available;
  while (excess > 0) {
    const widest = widths.indexOf(Math.max(...widths));
    widths[widest]--;
    excess--;
  }
  const columns = widths.map((width, index) => ({ width, index })).filter(col => col.width > 0);
  return (...cells) => columns.map(col => padRight(cells[col.index], col.width)).join(' ');
}

/**
 * Slice visible display columns [startCol, endCol) from `str` in a grapheme-safe manner.
 * Double-width graphemes straddling startCol or endCol emit a single space for the visible half.
 * When `opts.plain === true`, strips ANSI SGR/OSC-8; otherwise preserves SGR/OSC-8 and closes any open sequence.
 * Pads with spaces when `opts.pad !== false` so visibleLength(result) === Math.max(0, endCol - startCol).
 */
export function sliceVisible(str, startCol, endCol, opts = {}) {
  const start = Math.max(0, Math.floor(Number(startCol) || 0));
  const end = Math.max(start, Math.floor(Number(endCol) || 0));
  const targetWidth = end - start;
  if (targetWidth <= 0) return '';

  const pad = opts?.pad !== false;
  const plainOnly = opts?.plain === true;
  const raw = String(str ?? '').replace(/\t/g, '  ');
  const plain = stripAnsi(raw);

  if (plainOnly) {
    let out = '';
    let col = 0;
    let outWidth = 0;

    for (const seg of segmentGraphemes(plain)) {
      const w = graphemeDisplayWidth(seg);
      const segStart = col;
      const segEnd = col + w;
      col = segEnd;

      if (w === 0) continue;
      if (segEnd <= start) continue;
      if (segStart >= end) break;

      if (segStart < start && segEnd > start) {
        const overlap = Math.min(segEnd, end) - start;
        out += ' '.repeat(overlap);
        outWidth += overlap;
        if (segEnd >= end) break;
        continue;
      }

      if (segEnd > end) {
        const overlap = end - segStart;
        out += ' '.repeat(overlap);
        outWidth += overlap;
        break;
      }

      out += seg;
      outWidth += w;
      if (segEnd >= end) break;
    }

    if (pad && outWidth < targetWidth) {
      out += ' '.repeat(targetWidth - outWidth);
    }
    return out;
  }

  const ansiRe = /\x1b(?:\[[0-9;]*m|\]8;[^\x07\x1b]*(?:\x07|\x1b\\))/g;
  let rawIdx = 0;
  let col = 0;
  let out = '';
  let outWidth = 0;
  let started = false;
  let pendingSgr = [];
  let pendingOsc8 = null;
  let activeSgr = false;
  let activeOsc8 = false;

  const isResetSgr = (seq) => seq === '\x1b[0m' || seq === '\x1b[m';
  const isCloseOsc8 = (seq) => seq === '\x1b]8;;\x07' || seq === '\x1b]8;;\x1b\\';

  const flushPending = () => {
    if (started) return;
    started = true;
    if (pendingSgr.length > 0) {
      out += pendingSgr.join('');
      activeSgr = true;
      pendingSgr = [];
    }
    if (pendingOsc8) {
      out += pendingOsc8;
      activeOsc8 = true;
      pendingOsc8 = null;
    }
  };

  const handleSeq = (seq, emitNow) => {
    if (seq.startsWith('\x1b]8;')) {
      if (isCloseOsc8(seq)) {
        if (emitNow && activeOsc8) {
          out += seq;
          activeOsc8 = false;
        }
        pendingOsc8 = null;
      } else if (emitNow) {
        out += seq;
        activeOsc8 = true;
        pendingOsc8 = null;
      } else {
        pendingOsc8 = seq;
      }
      return;
    }
    if (isResetSgr(seq)) {
      if (emitNow && activeSgr) {
        out += seq;
        activeSgr = false;
      }
      pendingSgr = [];
    } else if (emitNow) {
      out += seq;
      activeSgr = true;
    } else {
      pendingSgr.push(seq);
    }
  };

  const consumeAnsi = (emitNow) => {
    while (rawIdx < raw.length && raw.charCodeAt(rawIdx) === 0x1b) {
      ansiRe.lastIndex = rawIdx;
      const m = ansiRe.exec(raw);
      if (m && m.index === rawIdx) {
        handleSeq(m[0], emitNow);
        rawIdx += m[0].length;
      } else {
        break;
      }
    }
  };

  const skipSegmentInRaw = (segLen, emitAnsi) => {
    let remaining = segLen;
    while (remaining > 0 && rawIdx < raw.length) {
      consumeAnsi(emitAnsi);
      if (rawIdx >= raw.length) break;
      rawIdx++;
      remaining--;
    }
  };

  const copySegmentFromRaw = (segLen) => {
    let remaining = segLen;
    while (remaining > 0 && rawIdx < raw.length) {
      consumeAnsi(true);
      if (rawIdx >= raw.length) break;
      out += raw[rawIdx++];
      remaining--;
    }
  };

  for (const seg of segmentGraphemes(plain)) {
    const w = graphemeDisplayWidth(seg);
    const segStart = col;
    const segEnd = col + w;
    col = segEnd;

    if (segEnd <= start) {
      skipSegmentInRaw(seg.length, false);
      continue;
    }

    if (segStart >= end) break;

    consumeAnsi(started);

    if (w === 0) {
      skipSegmentInRaw(seg.length, started);
      continue;
    }

    if (segStart < start && segEnd > start) {
      const overlap = Math.min(segEnd, end) - start;
      flushPending();
      out += ' '.repeat(overlap);
      outWidth += overlap;
      skipSegmentInRaw(seg.length, true);
      if (segEnd >= end) break;
      continue;
    }

    if (segEnd > end) {
      const overlap = end - segStart;
      flushPending();
      out += ' '.repeat(overlap);
      outWidth += overlap;
      skipSegmentInRaw(seg.length, false);
      break;
    }

    flushPending();
    copySegmentFromRaw(seg.length);
    outWidth += w;
    if (segEnd >= end) break;
  }

  if (activeOsc8) {
    out += '\x1b]8;;\x07';
    activeOsc8 = false;
  }
  if (activeSgr) {
    out += '\x1b[0m';
    activeSgr = false;
  }

  if (pad && outWidth < targetWidth) {
    out += ' '.repeat(targetWidth - outWidth);
  }
  return out;
}

function styleDimBackdrop(plainSegment) {
  if (!plainSegment) return '';
  if (!isColorEnabled()) return plainSegment;
  const fg = hasTruecolor() ? '\x1b[38;2;92;98;112m' : '\x1b[90m';
  return `\x1b[0m\x1b[2m${fg}${plainSegment}\x1b[0m`;
}

function styleShadowSegment(plainSegment) {
  if (!plainSegment) return '';
  if (!isColorEnabled()) return plainSegment;
  if (hasTruecolor()) {
    return `\x1b[0m\x1b[2m\x1b[48;2;14;16;22m\x1b[38;2;58;62;74m${plainSegment}\x1b[0m`;
  }
  return `\x1b[0m\x1b[2m\x1b[90m${plainSegment}\x1b[0m`;
}

/**
 * Dim a single background line for modal backdrop compositing.
 * Returns a plain stripped string with zero ANSI color escapes when NO_COLOR is active.
 */
export function dimBackdropLine(line, width) {
  const targetW = Math.max(0, Math.floor(Number(width) || 0));
  if (targetW === 0) return '';
  const clean = stripAnsi(line).replace(/\t/g, '  ');
  const plain = sliceVisible(clean, 0, targetW, { plain: true, pad: true });
  return styleDimBackdrop(plain);
}

/**
 * Composite a centered modal overlay onto a dimmed background frame with an optional subtle 1-cell drop shadow.
 * Guarantees visibleLength(row) === width for every output row 0 .. height - 1.
 */
export function compositeCenteredOverlay(bgLines, modalLines, width, height, opts = {}) {
  const W = Math.max(0, Math.floor(Number(width) || 0));
  const H = Math.max(0, Math.floor(Number(height) || 0));
  const safeBg = Array.isArray(bgLines) ? bgLines : [];
  const safeModal = Array.isArray(modalLines) ? modalLines : [];

  const fullModalH = safeModal.length;
  const modalH = Math.min(H, fullModalH);
  const rawModalW = safeModal[0] ? visibleLength(safeModal[0]) : 40;
  const modalW = Math.min(W, Math.max(0, rawModalW));
  const topPad = Math.max(0, Math.floor((H - modalH) / 2));
  const leftPad = Math.max(0, Math.floor((W - modalW) / 2));
  const rightStart = leftPad + modalW;

  const colorOn = isColorEnabled();
  const useShadow =
    opts?.shadow !== false &&
    colorOn &&
    getIconMode() !== 'ascii' &&
    modalH > 0 &&
    modalW > 0 &&
    rightStart < W &&
    topPad + modalH < H;
  const useNoColorHalo = !colorOn && modalH > 0 && modalW > 0;

  const out = [];
  for (let r = 0; r < H; r++) {
    const bgClean = stripAnsi(safeBg[r] ?? '').replace(/\t/g, '  ');
    const bgPlain = sliceVisible(bgClean, 0, W, { plain: true, pad: true });

    if (r < topPad || r >= topPad + modalH) {
      if (useNoColorHalo && (r === topPad - 1 || r === topPad + modalH)) {
        const haloStart = Math.max(0, leftPad - 1);
        const haloEnd = Math.min(W, rightStart + 1);
        const leftPart =
          haloStart > 0 ? sliceVisible(bgPlain, 0, haloStart, { plain: true, pad: true }) : '';
        const haloPart = ' '.repeat(Math.max(0, haloEnd - haloStart));
        const rightPart =
          haloEnd < W ? sliceVisible(bgPlain, haloEnd, W, { plain: true, pad: true }) : '';
        out.push(leftPart + haloPart + rightPart);
      } else if (useShadow && r === topPad + modalH) {
        const shadowStart = Math.min(W, leftPad + 1);
        const shadowEnd = Math.min(W, leftPad + modalW + 1);
        const leftPart =
          shadowStart > 0
            ? styleDimBackdrop(sliceVisible(bgPlain, 0, shadowStart, { plain: true, pad: true }))
            : '';
        const shadowPart =
          shadowEnd > shadowStart
            ? styleShadowSegment(sliceVisible(bgPlain, shadowStart, shadowEnd, { plain: true, pad: true }))
            : '';
        const rightPart =
          shadowEnd < W
            ? styleDimBackdrop(sliceVisible(bgPlain, shadowEnd, W, { plain: true, pad: true }))
            : '';
        out.push(leftPart + shadowPart + rightPart);
      } else {
        out.push(styleDimBackdrop(bgPlain));
      }
      continue;
    }

    let leftPart = '';
    if (leftPad > 0) {
      if (useNoColorHalo) {
        const leftBgEnd = Math.max(0, leftPad - 1);
        leftPart =
          (leftBgEnd > 0 ? sliceVisible(bgPlain, 0, leftBgEnd, { plain: true, pad: true }) : '') + ' ';
      } else {
        leftPart = styleDimBackdrop(sliceVisible(bgPlain, 0, leftPad, { plain: true, pad: true }));
      }
    }

    const rawCenter = padRight(safeModal[r - topPad] ?? '', modalW);
    const centerPart = colorOn ? `\x1b[0m${rawCenter}\x1b[0m` : rawCenter;

    let rightPart = '';
    if (rightStart < W) {
      if (useNoColorHalo) {
        const restStart = rightStart + 1;
        rightPart =
          ' ' + (restStart < W ? sliceVisible(bgPlain, restStart, W, { plain: true, pad: true }) : '');
      } else if (useShadow && r > topPad) {
        const shadowCell = sliceVisible(bgPlain, rightStart, rightStart + 1, { plain: true, pad: true });
        const restStart = rightStart + 1;
        const rest =
          restStart < W
            ? styleDimBackdrop(sliceVisible(bgPlain, restStart, W, { plain: true, pad: true }))
            : '';
        rightPart = styleShadowSegment(shadowCell) + rest;
      } else {
        rightPart = styleDimBackdrop(sliceVisible(bgPlain, rightStart, W, { plain: true, pad: true }));
      }
    }

    out.push(leftPart + centerPart + rightPart);
  }

  return opts?.withMeta ? { lines: out, topPad, leftPad, modalW, modalH, fullModalH } : out;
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
  for (const { text: segment, width: gw } of segmentWrapCells(str)) {
    if (curW > 0 && curW + gw > maxWidth) {
      chunks.push({ text: cur, width: curW });
      cur = segment;
      curW = gw;
    } else if (curW === 0 && gw > maxWidth) {
      // Never emit a segment wider than maxWidth (e.g. CJK char when maxWidth === 1)
      chunks.push({ text: asciiTextMode || currentIconMode === 'ascii' ? '.' : '…', width: 1 });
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
  const clean = asciiSafe(sanitizeTextKeepVerbatim(text));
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
 * Find case-insensitive UTF-16 character indices matching `query` (or its whitespace-separated tokens)
 * inside plain `text`. Pure O(n) substring finder for search-result highlighting (#45).
 */
export function findSubstringMatchPositions(text, query) {
  const plain = String(text ?? '');
  const q = String(query ?? '').trim();
  if (!plain || !q) return [];
  const lower = plain.toLowerCase();
  const qLower = q.toLowerCase();
  const positions = new Set();

  const fullIdx = lower.indexOf(qLower);
  if (fullIdx !== -1) {
    for (let i = 0; i < qLower.length; i++) positions.add(fullIdx + i);
    return Array.from(positions).sort((a, b) => a - b);
  }

  const tokens = qLower.split(/\s+/).filter(Boolean);
  for (const tok of tokens) {
    const idx = lower.indexOf(tok);
    if (idx !== -1) {
      for (let i = 0; i < tok.length; i++) positions.add(idx + i);
    }
  }
  return Array.from(positions).sort((a, b) => a - b);
}

/**
 * Highlight matched characters in `text` using grapheme-safe spans while preserving exact `visibleLength`.
 * Accepts either a query string or an array/Set of 0-based UTF-16 character indices into `plain`.
 * Gracefully degrades under `NO_COLOR` (underline-only, zero ANSI color SGR codes).
 */
export function highlightMatchedText(text, queryOrPositions, opts = {}) {
  const plain = stripAnsi(String(text ?? ''));
  const baseStyle = typeof opts?.baseStyle === 'function' ? opts.baseStyle : (s) => s;
  if (!plain) return '';

  let posSet = null;
  if (queryOrPositions instanceof Set) {
    posSet = queryOrPositions;
  } else if (Array.isArray(queryOrPositions)) {
    posSet = new Set(queryOrPositions.filter((n) => Number.isInteger(n) && n >= 0 && n < plain.length));
  } else if (typeof queryOrPositions === 'string' && queryOrPositions.trim()) {
    posSet = new Set(findSubstringMatchPositions(plain, queryOrPositions));
  }

  if (!posSet || posSet.size === 0) {
    return baseStyle(plain);
  }

  const matchStyle =
    typeof opts?.matchStyle === 'function'
      ? opts.matchStyle
      : isColorEnabled()
        ? (s) => c.bold(c.underline(theme.accent(s)))
        : (s) => `\x1b[4m${s}\x1b[24m`;

  let out = '';
  let run = '';
  let runMatched = null;
  let utf16Offset = 0;

  const flushRun = () => {
    if (!run) return;
    out += runMatched ? matchStyle(run) : baseStyle(run);
    run = '';
  };

  for (const seg of segmentGraphemes(plain)) {
    const segStart = utf16Offset;
    const segEnd = segStart + seg.length;
    utf16Offset = segEnd;

    let segMatched = false;
    for (let i = segStart; i < segEnd; i++) {
      if (posSet.has(i)) {
        segMatched = true;
        break;
      }
    }

    if (runMatched !== null && segMatched !== runMatched) {
      flushRun();
    }
    runMatched = segMatched;
    run += seg;
  }
  flushRun();
  return out;
}

/**
 * Render a pure determinate progress bar of exact `barWidth` cells (Unicode `━`/`╸`/`─` or ASCII `=`/`>`/`-`).
 */
export function renderProgressBar(current, total, barWidth = 16, opts = {}) {
  const w = Math.max(4, Math.floor(Number(barWidth) || 16));
  const safeTotal = Math.max(1, Number(total) || 1);
  const ratio = Math.max(0, Math.min(1, (Number(current) || 0) / safeTotal));
  const filledFloat = ratio * w;
  const filled = Math.min(w, Math.floor(filledFloat));
  const hasHead = filled < w && ratio > 0 && filledFloat - filled >= 0.25;
  const empty = Math.max(0, w - filled - (hasHead ? 1 : 0));

  const isAscii = getIconMode() === 'ascii';
  const fillChar = isAscii ? '=' : '━';
  const headChar = isAscii ? '>' : '╸';
  const emptyChar = isAscii ? '-' : '─';

  const fillStyle = typeof opts?.fillStyle === 'function' ? opts.fillStyle : theme.accent;
  const emptyStyle = typeof opts?.emptyStyle === 'function' ? opts.emptyStyle : theme.border;

  const filledPart = filled > 0 ? fillStyle(fillChar.repeat(filled)) : '';
  const headPart = hasHead ? fillStyle(headChar) : '';
  const emptyPart = empty > 0 ? emptyStyle(emptyChar.repeat(empty)) : '';
  return filledPart + headPart + emptyPart;
}

/**
 * Render a rounded framed panel of exact dimensions (width x height) as an array of strings.
 * Supports optional embedded right-border `scrollbar: { offset, visible, total }` (#46)
 * and focus-aware border elevation (`focused` vs `dimInactive`).
 */
export function renderBox({
  title = '',
  rightTitle = '',
  width,
  height,
  content = [],
  focused = false,
  scrollbar = null,
  dimInactive = false,
}) {
  const w = Math.max(6, width);
  const h = Math.max(3, height);
  const innerW = w - 2;
  const innerH = h - 2;
  const borderCol = focused ? theme.borderFocus : dimInactive ? theme.muted : theme.border;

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

  // Optional embedded 1-cell proportional scrollbar along right border
  let thumbStart = -1;
  let thumbEnd = -1;
  if (
    scrollbar &&
    typeof scrollbar === 'object' &&
    innerH >= 2 &&
    Number(scrollbar.total) > Number(scrollbar.visible) &&
    Number(scrollbar.visible) > 0
  ) {
    const total = Math.max(1, Math.floor(Number(scrollbar.total)));
    const visible = Math.max(1, Math.floor(Number(scrollbar.visible)));
    const maxOff = Math.max(1, total - visible);
    const offset = Math.max(0, Math.min(Math.floor(Number(scrollbar.offset) || 0), maxOff));
    const thumbH = Math.max(1, Math.min(innerH, Math.round((visible / total) * innerH)));
    thumbStart = Math.max(0, Math.min(innerH - thumbH, Math.round((offset / maxOff) * (innerH - thumbH))));
    thumbEnd = thumbStart + thumbH;
  }

  const thumbGlyph = getIconMode() === 'ascii' ? '#' : '┃';
  const thumbCol = focused ? theme.accent : theme.subtle;

  const out = [];
  out.push(borderCol(BOX.tl) + topRendered + borderCol(BOX.tr));

  for (let i = 0; i < innerH; i++) {
    const line = content[i] ?? '';
    const rightBorder =
      i >= thumbStart && i < thumbEnd ? thumbCol(thumbGlyph) : borderCol(BOX.v);
    out.push(borderCol(BOX.v) + padRight(line, innerW) + rightBorder);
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
    case 'outdated-manual':
      // Outdated, but hm has no runnable updater (OS-/externally-managed): never looks like `update`.
      return theme.info(`${icons.update} manual`);
    case 'installed':
      // CLI utility with no upstream version source: present, nothing to compare against.
      return theme.muted(`${icons.ok} inst`);
    case 'pinned':
      return theme.accent2(`${icons.ahead} pin`);
    case 'shim-only':
      return theme.muted(`${icons.shim} shim`);
    case 'not-installed':
      return theme.muted(`${icons.avail} avail`);
    default:
      return theme.muted(`${currentIconMode === 'ascii' ? '?' : '·'} unk`);
  }
}
