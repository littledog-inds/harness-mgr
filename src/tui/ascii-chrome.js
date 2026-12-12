import { sanitizeText } from '../ansi.js';

/**
 * Sanitizes modal chrome text and, in `--ascii` mode, swaps Unicode punctuation for ASCII twins.
 * @param {unknown} str
 * @param {boolean} isAscii
 * @returns {string}
 */
export function normalizeAsciiChrome(str, isAscii) {
  const safe = sanitizeText(String(str ?? ''));
  if (!isAscii) return safe;
  return safe
    .replaceAll('—', '-')
    .replaceAll('–', '-')
    .replaceAll('·', '|')
    .replaceAll('…', '...')
    .replaceAll('↑', '^')
    .replaceAll('↓', 'v')
    .replaceAll('→', '->')
    .replaceAll('←', '<-')
    .replaceAll('▸', '>')
    .replaceAll('±', '+/-')
    .replaceAll('×', 'x')
    .replaceAll('●', '*')
    .replaceAll('■', '#')
    .replaceAll('▌', '_');
}
