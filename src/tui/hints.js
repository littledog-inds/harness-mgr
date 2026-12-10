/**
 * Width-aware Inspector hint helpers (#508).
 */
import { getIconMode, theme } from '../ansi.js';
import { isAsciiMode, truncateVisible, visibleLength } from '../text.js';

/**
 * Fit an action footer into `width` without clipping the primary CTA (the last hint).
 * Tries, in order: normal spacing, tight spacing, short labels, then drops secondary
 * hints from right to left.
 *
 * @param {Array<{ key: string, label: string, short?: string, style?: (s: string) => string }>} hints
 * @param {number} width
 * @returns {string}
 */
export function fitActionHints(hints, width) {
  const render = (list, gap, useShort) =>
    ' ' +
    list
      .map((h) => `${theme.keyCap(h.key)} ${(h.style || theme.text)((useShort && h.short) || h.label)}`)
      .join(gap);
  const list = [...hints];
  for (const [gap, useShort] of [['  ', false], [' ', false], [' ', true]]) {
    const line = render(list, gap, useShort);
    if (visibleLength(line) <= width) return line;
  }
  while (list.length > 1) {
    list.splice(list.length - 2, 1);
    const line = render(list, ' ', true);
    if (visibleLength(line) <= width) return line;
  }
  return truncateVisible(render(list, ' ', true), width);
}

/**
 * Greedily pack `sep`-joined segments into lines of at most `width`, never splitting a segment.
 *
 * @param {string} line
 * @param {string} sep
 * @param {number} width
 * @returns {string[]}
 */
export function packSegments(line, sep, width) {
  const out = [];
  for (const part of line.split(sep)) {
    const last = out[out.length - 1];
    if (last !== undefined && visibleLength(last + sep + part) <= width) out[out.length - 1] = last + sep + part;
    else out.push(part);
  }
  return out;
}

/**
 * Middle-truncate a filesystem path so the basename survives: `~\…\bin\claude.exe`.
 *
 * @param {string} value
 * @param {number} width
 * @returns {string}
 */
export function truncatePathMiddle(value, width) {
  if (visibleLength(value) <= width) return value;
  const sep = value.includes('\\') ? '\\' : '/';
  const parts = value.split(sep);
  const base = parts.pop() || '';
  if (!parts.length || !base) return truncateVisible(value, width);
  const dots = isAsciiMode() || getIconMode() === 'ascii' ? '...' : '…';
  const head = parts.shift();
  let prefix = `${head}${sep}${dots}${sep}`;
  if (visibleLength(prefix + base) > width) prefix = `${dots}${sep}`;
  if (visibleLength(prefix + base) > width) return truncateVisible(base, width);
  let tail = base;
  while (parts.length) {
    const next = `${parts.pop()}${sep}${tail}`;
    if (visibleLength(prefix + next) > width) break;
    tail = next;
  }
  return prefix + tail;
}
