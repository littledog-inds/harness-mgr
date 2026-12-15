import { BOX, padRight, theme, truncateVisible, visibleLength } from '../ansi.js';

/** Inspectors can reserve a fixed column or scale it to the available width. */
export function kvRow(label, value, innerW, labelWidth = Math.max(10, visibleLength(label) + 1)) {
  const prefix = padRight(theme.muted(label), labelWidth);
  return ' ' + prefix + truncateVisible(value, Math.max(4, innerW - labelWidth - 2));
}

export function ecosystemLabelWidth(innerW) {
  return Math.min(10, Math.max(6, Math.floor(innerW * 0.3)));
}

/** Candidates are ordered from most informative to shortest. */
export function buildModalFooter(candidates, width, clip = truncateVisible) {
  const line = candidates.find((candidate) => visibleLength(candidate) <= width) ?? candidates.at(-1) ?? '';
  return clip(line, width);
}

export function computeScrollWindow(selected, totalItems, maxVisible, prevScrollStart = 0) {
  if (totalItems <= 0 || maxVisible <= 0) {
    return { selected: 0, scrollStart: 0, visibleCount: 0 };
  }
  const sel = Math.max(0, Math.min(selected || 0, totalItems - 1));
  const cap = Math.max(1, Math.min(totalItems, maxVisible));
  let start = Math.max(0, Math.min(prevScrollStart || 0, Math.max(0, totalItems - cap)));
  if (sel < start) start = sel;
  if (sel >= start + cap) start = sel - cap + 1;
  start = Math.max(0, Math.min(start, Math.max(0, totalItems - cap)));
  return { selected: sel, scrollStart: start, visibleCount: Math.min(cap, totalItems - start) };
}

export function isEscapeKey(key, str) {
  return key?.name === 'escape' || str === '\x1b';
}

export function isSpaceKey(key, str) {
  return key?.name === 'space' || str === ' ';
}

export function ruleLine(innerW) {
  return ' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2)));
}

export const doctorRow = (label, value, innerW) => kvRow(label, value, innerW, 10);

export const ecosystemRow = (label, value, innerW) => kvRow(label, value, innerW, ecosystemLabelWidth(innerW));
