import { getIconMode, padRight, truncateVisible, visibleLength } from '../ansi.js';

export function getGlyphs() {
  if (getIconMode() === 'ascii') {
    return {
      isAscii: true,
      left: '<',
      right: '>',
      arrowR: '>',
      dot: '*',
      sep: '|',
      cursor: '_',
      ellipsis: '...',
      arrowsUD: '^v',
      arrowsLR: '<>',
    };
  }
  return {
    isAscii: false,
    left: '◂',
    right: '▸',
    arrowR: '▸',
    dot: '•',
    sep: '·',
    cursor: '▌',
    ellipsis: '…',
    arrowsUD: '↑↓',
    arrowsLR: '←→',
  };
}

export function clipText(str, maxWidth) {
  if (maxWidth <= 0) return '';
  const raw = String(str ?? '');
  const isAscii = getIconMode() === 'ascii';
  const normalized = isAscii ? raw.replaceAll('·', '|').replaceAll('…', '.') : raw;
  if (visibleLength(normalized) <= maxWidth) return normalized;
  const clipped = truncateVisible(normalized, maxWidth);
  return isAscii ? clipped.replaceAll('…', '.') : clipped;
}

export function padCell(str, width) {
  return padRight(clipText(str, width), width);
}
