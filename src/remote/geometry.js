// Layout geometry auditor for captured TUI frames (#447)

import { visibleLength } from '../text.js';
import { HOME_PATH_RE } from './ansi-render.js';
import { REMOTE_RESIZE_LIMITS } from './protocol.js';

// Box tracing is super-linear in corner count, and the frame may come from an untrusted server.
const MAX_BOX_CORNERS = 256;
const MAX_FRAME_CHARS = 1024 * 1024;

const BOX_STYLES = [
  { style: 'rounded', tl: '╭', tr: '╮', bl: '╰', br: '╯' },
  { style: 'square', tl: '┌', tr: '┐', bl: '└', br: '┘' },
  { style: 'heavy', tl: '┏', tr: '┓', bl: '┗', br: '┛' },
  { style: 'double', tl: '╔', tr: '╗', bl: '╚', br: '╝' },
  { style: 'ascii', tl: '+', tr: '+', bl: '+', br: '+' },
];
const UNICODE_SIDES = new Set('│┃║├┤┼┣┫╋╠╣╬');
// `#` is the ASCII scrollbar thumb drawn over a right border.
const ASCII_SIDES = new Set('|+#');

const RAW_ESC_RE = /\x1b(?:\[[0-9;]*m)?|\[(?:\d{1,3};)+\d{1,3}m|\[0m/g;
const JS_ARTIFACT_RE = /\[object [A-Z]\w*\]|\bundefined\b|\bNaN\b/g;

const segmenter = new Intl.Segmenter();

/** One entry per terminal column; the second column of a wide glyph is `''`. */
function toColumns(line) {
  const cols = [];
  for (const { segment } of segmenter.segment(line)) {
    const width = visibleLength(segment);
    if (width === 0) continue;
    cols.push(segment);
    for (let i = 1; i < width; i++) cols.push('');
  }
  return cols;
}

function isTopLeft(grid, x, y, spec, allowOverlap = false) {
  if (grid[y][x] !== spec.tl) return false;
  if (spec.style !== 'ascii') return true;
  // A titled dialog can start on a background rule. Treat "-+- " as a candidate only
  // during corner collection: a divider must not interrupt another box's top edge.
  const row = grid[y];
  const below = grid[y + 1]?.[x];
  if (row[x - 1] === '-' && !(allowOverlap && row[x + 2] === ' ')) return false;
  return row[x + 1] === '-' && (below === '|' || below === '#');
}

/**
 * @param {string[][]} grid
 * @param {number} x
 * @param {number} y
 * @param {typeof BOX_STYLES[number]} spec
 * @param {(x: number, y: number) => boolean} [hidden]
 */
function findTopRight(grid, x, y, spec, hidden = () => false) {
  const row = grid[y];
  let overlap = -1;
  for (let i = x + 1; i < row.length; i++) {
    if (hidden(i, y)) break;
    if (spec.style === 'ascii') {
      if (isTopLeft(grid, i, y, spec)) break;
      if (row[i] !== '+' || row[i - 1] !== '-') continue;
      if (row[i + 1] !== '-') return i;
      // A rule can continue behind the right corner too. Prefer an unambiguous
      // corner over an interior junction and require a side below the fallback.
      const below = grid[y + 1]?.[i];
      if (row[x + 2] === ' ' && (below === '|' || below === '#')) overlap = i;
    } else if (row[i] === spec.tr) return i;
    else if (row[i] === spec.tl) return -1;
  }
  return overlap;
}

/**
 * A dialog over a rule has its own bottom corners or continues to the frame boundary.
 * @param {string[][]} grid
 * @param {number} x
 * @param {number} y
 * @param {number} x2
 */
function isAsciiDialog(grid, x, y, x2) {
  let sidesContinue = true;
  for (let i = y + 1; i < grid.length; i++) {
    const row = grid[i];
    if (!ASCII_SIDES.has(row[x]) || !ASCII_SIDES.has(row[x2])) sidesContinue = false;
    if (row[x] !== '+' || row[x2] !== '+' || row[x + 1] !== '-' || row[x2 - 1] !== '-') continue;
    // A background rule can touch the bottom too. Look for a wider panel
    // where a bottom corner lines up with a vertical side, even if the top is clipped.
    for (const step of [-1, 1]) {
      let col = (step < 0 ? x : x2) + step;
      if (row[col] !== '-') continue;
      while (row[col] === '-' || (row[col] === '+' && row[col + step] === '-')) col += step;
      if (row[col] !== '+') continue;
      // A continuous top rule makes a single pipe touching text ambiguous.
      // Two aligned sides are stronger evidence, except for numeric labels.
      const through = grid[y][col] === '-' && grid[y][col + step] === '-';
      let markers = 0;
      for (let above = y + 1; above < i; above++) {
        const line = grid[above];
        if (!ASCII_SIDES.has(line[col])) continue;
        if ((through || line[col] !== '|') && /[0-9]/.test(line[col + 1])) continue;
        markers++;
        if (markers >= 2 || !line[col + step]?.trim() || (!through && line[col] === '|')) return false;
      }
    }
    return true;
  }
  return sidesContinue;
}

/**
 * Trace one box clockwise from its top-left corner. `covered(x, y)` marks cells hidden under another
 * box (a modal drawn over a panel), which are not tears.
 */
function traceBox(grid, x, y, spec, covered, hidden = covered) {
  const sides = spec.style === 'ascii' ? ASCII_SIDES : UNICODE_SIDES;
  const x2 = findTopRight(grid, x, y, spec, hidden);
  const overlapsLeft = spec.style === 'ascii' && grid[y][x - 1] === '-';
  const overlapsRight = spec.style === 'ascii' && grid[y][x2 + 1] === '-';
  if (x2 < 0 || ((overlapsLeft || overlapsRight) && !isAsciiDialog(grid, x, y, x2))) {
    // A labelled -+- junction without a matching corner is just a divider.
    if (overlapsLeft) return null;
    let end = x + 1;
    while (end < grid[y].length && !covered(end, y)) end++;
    if (end < grid[y].length && !(grid[y][end - 1] === ' ' && grid[y][end - 2] === ' ' && !hidden(end, y))) return null;
    return { x, y, w: grid[y].length - x, h: 1, tornEdges: ['top'] };
  }
  const torn = new Set();
  let bottom = -1;
  let last = y;
  for (let row = y + 1; row < grid.length; row++) {
    const ch = grid[row][x];
    const rightCh = grid[row][x2];
    // ASCII junctions also use `+`, so require the matching right corner before closing the box.
    if (ch === spec.bl && (spec.style !== 'ascii' || (rightCh === '+' && grid[row][x + 1] !== ' '))) {
      bottom = row;
      break;
    }
    // Bottom edge whose left corner is under an overlay (a toast): a right corner closes the row and the
    // left side stops. A corner that belongs to the overlay, or an ASCII `+` (also a divider), needs
    // the right side to stop too.
    if (rightCh === spec.br && !sides.has(ch) && hidden(x, row) && !sides.has(grid[row + 1]?.[x]) && !((spec.style === 'ascii' || hidden(x2, row)) && sides.has(grid[row + 1]?.[x2]))) {
      bottom = row;
      break;
    }
    if (!sides.has(ch) && !covered(x, row)) {
      torn.add('left');
      break;
    }
    if (!sides.has(rightCh) && !covered(x2, row)) torn.add('right');
    last = row;
  }
  if (bottom >= 0) {
    if (grid[bottom][x2] !== spec.br && !covered(x2, bottom)) torn.add('bottom');
  } else if (!torn.has('left') && !covered(x, last + 1)) {
    torn.add('bottom');
  }
  const end = bottom >= 0 ? bottom : last;
  return { x, y, w: x2 - x + 1, h: end - y + 1, tornEdges: [...torn] };
}

function findBoxes(grid) {
  const corners = [];
  let skipped = false;
  grid.forEach((row, y) => {
    row.forEach((_, x) => {
      const spec = BOX_STYLES.find((s) => isTopLeft(grid, x, y, s, true));
      if (!spec) return;
      if (corners.length < MAX_BOX_CORNERS) corners.push({ x, y, spec });
      else skipped = true;
    });
  });
  const nothing = () => false;
  const intact = corners
    .map((c) => ({ c, box: traceBox(grid, c.x, c.y, c.spec, nothing) }))
    .filter(({ box }) => box && box.tornEdges.length === 0);
  const boxes = [];
  for (const c of corners) {
    // Only boxes that do not enclose `c`'s top-left corner can occlude `c`.
    const others = intact
      .filter((o) => o.c !== c && !(c.x >= o.box.x && c.x < o.box.x + o.box.w && c.y >= o.box.y && c.y < o.box.y + o.box.h))
      .map((o) => o.box);
    const hasBlankHaloRow = (b, row) => {
      const line = grid[row];
      if (!line) return false;
      const start = Math.max(0, b.x);
      const end = Math.min(line.length, b.x + b.w);
      if (end <= start) return false;
      for (let col = start; col < end; col++) {
        if (line[col] !== ' ') return false;
      }
      return true;
    };
    const within = (margin) => (x, y) =>
      others.some((b) => {
        if (x < b.x - margin || x >= b.x + b.w + margin) return false;
        if (y >= b.y && y < b.y + b.h) return true;
        if (margin > 0 && (y === b.y - 1 || y === b.y + b.h)) return hasBlankHaloRow(b, y);
        return false;
      });
    // `covered` tolerates the 1-cell NO_COLOR halo around an overlay; `hidden` means strictly underneath it.
    const box = traceBox(grid, c.x, c.y, c.spec, within(1), within(0));
    if (!box) continue;
    boxes.push({
      x: box.x + 1,
      y: box.y + 1,
      w: box.w,
      h: box.h,
      style: c.spec.style,
      closed: box.tornEdges.length === 0,
      tornEdges: box.tornEdges,
    });
  }
  return { boxes, skipped };
}

/** @param {(m: RegExpMatchArray, line: string) => object} [extra] */
function locate(lines, regex, extra) {
  return lines.flatMap((line, i) =>
    [...line.matchAll(regex)].map((m) => ({
      row: i + 1,
      col: visibleLength(line.slice(0, m.index)) + 1,
      ...extra?.(m, line),
    }))
  );
}

/**
 * Audit a plain-text frame. All rows and columns are 1-based, like `hm remote mouse`.
 * Truncations are reported but are normal in narrow layouts, so they do not clear `ok`.
 *
 * @param {string} plainText ANSI-free screen text
 * @param {{ cols?: number, rows?: number }} [dims]
 */
export function analyzeScreenGeometry(plainText, dims = {}) {
  const { maxCols, maxRows } = REMOTE_RESIZE_LIMITS;
  const cols = Math.max(0, Math.min(maxCols, Number(dims.cols) || 0));
  const rows = Math.max(0, Math.min(maxRows, Number(dims.rows) || 0));
  const raw = String(plainText ?? '');
  const all = raw.slice(0, MAX_FRAME_CHARS).replace(/\r\n?/g, '\n').split('\n');
  if (all.at(-1) === '') all.pop();
  // One column past the limit is kept so overflow is still reported. A two-column emoji sequence can
  // take about 20 UTF-16 units, so allow generously more than one unit per column.
  const maxLineChars = (maxCols + 1) * 16;
  const kept = all.slice(0, maxRows);
  const lines = kept.map((line) => line.slice(0, maxLineChars));
  const widths = lines.map((line) => visibleLength(line.trimEnd()));
  const overflowLines = cols > 0 ? widths.flatMap((width, i) => (width > cols ? [{ row: i + 1, width }] : [])) : [];
  const { boxes, skipped } = findBoxes(lines.map(toColumns));
  // A frame that was only partly examined must never pass.
  const incomplete =
    skipped || raw.length > MAX_FRAME_CHARS || all.length > kept.length || kept.some((line) => line.length > maxLineChars);
  const truncations = locate(lines, /…/g, (_, line) => ({ line: line.trim() }));
  const rawEscLeaks = locate(lines, RAW_ESC_RE);
  const jsArtifacts = locate(lines, JS_ARTIFACT_RE, (m) => ({ match: m[0] }));
  // Positions only: echoing the matched path would leak what this audit is meant to catch.
  const unredactedHomePaths = lines.flatMap((line, i) =>
    [...line.matchAll(HOME_PATH_RE)]
      .filter((m) => !/^(?:\[|\*|~|…)/.test(m[1]))
      .map((m) => ({ row: i + 1, col: visibleLength(line.slice(0, m.index)) + 1 }))
  );
  return {
    cols,
    rows,
    lineCount: lines.length,
    maxLineWidth: Math.max(0, ...widths),
    overflowLines,
    boxes,
    incomplete,
    truncations,
    rawEscLeaks,
    jsArtifacts,
    unredactedHomePaths,
    ok:
      !incomplete &&
      overflowLines.length === 0 &&
      !(rows > 0 && all.length > rows) &&
      boxes.every((b) => b.closed) &&
      rawEscLeaks.length === 0 &&
      jsArtifacts.length === 0 &&
      unredactedHomePaths.length === 0,
  };
}
