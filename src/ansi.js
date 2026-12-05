// Truecolor-aware TUI styling, semantic theme tokens, box-drawing primitives, and text layout helpers
// Follows tui-design system: NO_COLOR precedence, transparent base, muted precision palette, shape+label status.

const NO_COLOR = Boolean(process.env.NO_COLOR && process.env.NO_COLOR.length > 0);
const HAS_TRUECOLOR =
  !NO_COLOR &&
  (process.env.COLORTERM === 'truecolor' ||
    process.env.COLORTERM === '24bit' ||
    Boolean(process.env.WT_SESSION) ||
    process.platform === 'win32');

const fgRgb = (r, g, b) => (s) => (NO_COLOR ? String(s) : HAS_TRUECOLOR ? `\x1b[38;2;${r};${g};${b}m${s}\x1b[39m` : String(s));
const bgRgb = (r, g, b) => (s) => (NO_COLOR ? String(s) : HAS_TRUECOLOR ? `\x1b[48;2;${r};${g};${b}m${s}\x1b[49m` : String(s));
const wrap = (open, close = '\x1b[0m') => (s) => (NO_COLOR ? String(s) : `${open}${s}${close}`);

// Legacy-compatible styling helpers (used by CLI subcommands too)
export const c = {
  reset: NO_COLOR ? '' : '\x1b[0m',
  bold: (s) => `\x1b[1m${s}\x1b[22m`,
  dim: (s) => `\x1b[2m${s}\x1b[22m`,
  underline: (s) => `\x1b[4m${s}\x1b[24m`,
  red: HAS_TRUECOLOR ? fgRgb(224, 108, 117) : wrap('\x1b[31m', '\x1b[39m'),
  green: HAS_TRUECOLOR ? fgRgb(126, 198, 153) : wrap('\x1b[32m', '\x1b[39m'),
  yellow: HAS_TRUECOLOR ? fgRgb(229, 169, 60) : wrap('\x1b[33m', '\x1b[39m'),
  blue: HAS_TRUECOLOR ? fgRgb(124, 167, 217) : wrap('\x1b[34m', '\x1b[39m'),
  magenta: HAS_TRUECOLOR ? fgRgb(198, 138, 180) : wrap('\x1b[35m', '\x1b[39m'),
  cyan: HAS_TRUECOLOR ? fgRgb(124, 185, 194) : wrap('\x1b[36m', '\x1b[39m'),
  white: HAS_TRUECOLOR ? fgRgb(226, 230, 238) : wrap('\x1b[37m', '\x1b[39m'),
  gray: HAS_TRUECOLOR ? fgRgb(116, 124, 138) : wrap('\x1b[90m', '\x1b[39m'),
  inverse: (s) => `\x1b[7m${s}\x1b[27m`,
};

// Semantic TUI theme (crafted copper/slate palette — blends cleanly with dark Windows Terminal themes)
export const theme = {
  accent: HAS_TRUECOLOR ? fgRgb(229, 169, 60) : c.yellow,       // warm amber/copper
  accent2: HAS_TRUECOLOR ? fgRgb(124, 167, 217) : c.blue,       // steel blue
  ok: HAS_TRUECOLOR ? fgRgb(126, 198, 153) : c.green,           // sage green
  warn: HAS_TRUECOLOR ? fgRgb(229, 169, 60) : c.yellow,         // amber
  err: HAS_TRUECOLOR ? fgRgb(224, 108, 117) : c.red,            // muted coral
  info: HAS_TRUECOLOR ? fgRgb(137, 180, 250) : c.blue,          // cool steel
  text: HAS_TRUECOLOR ? fgRgb(222, 226, 234) : (s) => String(s),
  subtle: HAS_TRUECOLOR ? fgRgb(154, 162, 177) : c.gray,
  muted: HAS_TRUECOLOR ? fgRgb(104, 112, 126) : c.gray,
  border: HAS_TRUECOLOR ? fgRgb(70, 76, 88) : c.gray,
  borderFocus: HAS_TRUECOLOR ? fgRgb(186, 146, 78) : c.yellow,
  selBg: HAS_TRUECOLOR ? '\x1b[48;2;40;45;56m' : NO_COLOR ? '\x1b[7m' : '\x1b[48;5;237m',
  selReset: HAS_TRUECOLOR ? '\x1b[49m' : NO_COLOR ? '\x1b[27m' : '\x1b[49m',
  tabActive: (s) =>
    NO_COLOR
      ? `\x1b[1m\x1b[4m${s}\x1b[24m\x1b[22m`
      : HAS_TRUECOLOR
        ? `\x1b[48;2;46;50;62m\x1b[38;2;229;169;60m\x1b[1m${s}\x1b[0m`
        : `\x1b[7m\x1b[1m${s}\x1b[0m`,
  keyCap: (k) =>
    NO_COLOR
      ? `[${k}]`
      : HAS_TRUECOLOR
        ? `\x1b[48;2;44;48;58m\x1b[38;2;229;169;60m ${k} \x1b[0m`
        : `[${c.bold(k)}]`,
  chip: (text, colorFn) =>
    NO_COLOR
      ? `[${text}]`
      : HAS_TRUECOLOR
        ? `\x1b[48;2;34;38;46m${colorFn(` ${text} `)}\x1b[0m`
        : colorFn(`[${text}]`),
};

export const BOX = {
  tl: '╭',
  tr: '╮',
  bl: '╰',
  br: '╯',
  h: '─',
  v: '│',
  teeL: '├',
  teeR: '┤',
};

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

let currentIconMode = 'unicode';
export const icons = { ...ICONS_UNICODE };

export function setIconMode(mode) {
  currentIconMode = mode === 'nerd' ? 'nerd' : 'unicode';
  Object.assign(icons, currentIconMode === 'nerd' ? ICONS_NERD : ICONS_UNICODE);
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
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
}

export function stripAnsi(str) {
  return String(str ?? '').replace(/\x1b\[[0-9;]*m/g, '');
}

export function visibleLength(str) {
  return [...stripAnsi(str)].length;
}

export function truncateVisible(str, maxWidth) {
  const raw = String(str ?? '');
  if (maxWidth <= 0) return '';
  if (visibleLength(raw) <= maxWidth) return raw;

  // Preserve ANSI codes while truncating cleanly at grapheme/code-point boundary
  const ansiRe = /\x1b\[[0-9;]*m/g;
  let out = '';
  let vis = 0;
  let lastIdx = 0;
  const limit = Math.max(0, maxWidth - 1);

  for (const match of raw.matchAll(ansiRe)) {
    const chunk = raw.slice(lastIdx, match.index);
    for (const ch of chunk) {
      if (vis >= limit) return out + '…' + (NO_COLOR ? '' : '\x1b[0m');
      out += ch;
      vis++;
    }
    out += match[0];
    lastIdx = match.index + match[0].length;
  }

  const tail = raw.slice(lastIdx);
  for (const ch of tail) {
    if (vis >= limit) return out + '…' + (NO_COLOR ? '' : '\x1b[0m');
    out += ch;
    vis++;
  }
  return out;
}

export function padRight(str, width) {
  const s = String(str ?? '');
  const len = visibleLength(s);
  if (len >= width) return truncateVisible(s, width);
  return s + ' '.repeat(width - len);
}

/**
 * Highlight an entire row with a subtle background while keeping foreground colors intact.
 */
export function paintSelectedRow(content, width) {
  const padded = padRight(content, width);
  if (NO_COLOR) return `\x1b[7m${stripAnsi(padded)}\x1b[27m`;
  // Re-apply selection background after any inner full reset (\x1b[0m)
  const preserved = padded.replace(/\x1b\[0m/g, `\x1b[0m${theme.selBg}`);
  return `${theme.selBg}${preserved}\x1b[0m`;
}

/**
 * Wrap plain text into multiple lines of at most `width` cells.
 */
export function wrapText(text, width) {
  const clean = sanitizeText(text);
  if (width <= 4) return [clean.slice(0, Math.max(0, width))];
  const words = clean.split(/\s+/).filter(Boolean);
  const lines = [];
  let cur = '';
  for (const w of words) {
    if (!cur) {
      if (w.length > width) {
        lines.push(w.slice(0, width));
        cur = w.slice(width);
      } else {
        cur = w;
      }
    } else if (cur.length + 1 + w.length <= width) {
      cur += ' ' + w;
    } else {
      lines.push(cur);
      cur = w.length > width ? w.slice(0, width) : w;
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

  const out = [];
  out.push(borderCol(BOX.tl) + truncateVisible(topInner, innerW) + borderCol(BOX.tr));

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
