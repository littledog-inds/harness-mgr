// Layout geometry auditor for captured TUI frames (#447)

import { visibleLength } from '../ansi.js';
import { HOME_PATH_RE } from './ansi-render.js';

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

function isTopLeft(grid, x, y, spec) {
  if (grid[y][x] !== spec.tl) return false;
  if (spec.style !== 'ascii') return true;
  // In ASCII every corner is `+`: a top-left has a rule to its right and a side below it.
  const below = grid[y + 1]?.[x];
  return grid[y][x + 1] === '-' && (below === '|' || below === '#');
}

function findTopRight(row, x, spec) {
  for (let i = x + 1; i < row.length; i++) {
    if (spec.style === 'ascii') {
      if (row[i] === '+' && row[i - 1] === '-' && row[i + 1] !== '-') return i;
    } else if (row[i] === spec.tr) return i;
    else if (row[i] === spec.tl) return -1;
  }
  return -1;
}

/**
 * Trace one box clockwise from its top-left corner. `covered(x, y)` marks cells hidden under another
 * box (a modal drawn over a panel), which are not tears.
 */
function traceBox(grid, x, y, spec, covered, hidden = covered) {
  const sides = spec.style === 'ascii' ? ASCII_SIDES : UNICODE_SIDES;
  const x2 = findTopRight(grid[y], x, spec);
  if (x2 < 0) {
    let end = x + 1;
    while (end < grid[y].length && !covered(end, y)) end++;
    if (end < grid[y].length) return null;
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
  grid.forEach((row, y) => {
    row.forEach((_, x) => {
      const spec = BOX_STYLES.find((s) => isTopLeft(grid, x, y, s));
      if (spec) corners.push({ x, y, spec });
    });
  });
  const nothing = () => false;
  const intact = corners
    .map((c) => ({ c, box: traceBox(grid, c.x, c.y, c.spec, nothing) }))
    .filter(({ box }) => box && box.tornEdges.length === 0);
  const boxes = [];
  for (const c of corners) {
    const others = intact.filter((o) => o.c !== c).map((o) => o.box);
    const within = (margin) => (x, y) => others.some((b) => x >= b.x - margin && x < b.x + b.w + margin && y >= b.y && y < b.y + b.h);
    // `covered` tolerates the column beside an overlay; `hidden` means strictly underneath it.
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
  return boxes;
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
export function analyzeScreenGeometry(plainText, { cols = 0, rows = 0 } = {}) {
  const lines = String(plainText ?? '').replace(/\r\n?/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  const widths = lines.map((line) => visibleLength(line.trimEnd()));
  const overflowLines = cols > 0 ? widths.flatMap((width, i) => (width > cols ? [{ row: i + 1, width }] : [])) : [];
  const boxes = findBoxes(lines.map(toColumns));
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
    truncations,
    rawEscLeaks,
    jsArtifacts,
    unredactedHomePaths,
    ok:
      overflowLines.length === 0 &&
      !(rows > 0 && lines.length > rows) &&
      boxes.every((b) => b.closed) &&
      rawEscLeaks.length === 0 &&
      jsArtifacts.length === 0 &&
      unredactedHomePaths.length === 0,
  };
}
