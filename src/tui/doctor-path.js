// Pure TUI helpers for Doctor PATH pending-restart findings (`path-pending-restart`).

import { c, theme, sanitizeText, truncateVisible } from '../ansi.js';

/**
 * Append inspector lines for a `path-pending-restart` Doctor item.
 * @param {string[]} content
 * @param {Record<string, any>} item
 * @param {string} sep
 * @param {number} innerW
 * @param {number} innerH
 * @param {{ kvRow: (label: string, value: string, w: number) => string, pushWrapped: (...args: any[]) => void }} helpers
 */
export function renderPathPendingRestartInspector(content, item, sep, innerW, innerH, { kvRow, pushWrapped }) {
  content.push(` ${c.bold(theme.info(sanitizeText(item.title || 'PATH update pending restart')))}`);
  content.push(sep);
  content.push(kvRow('Status', theme.info('Saved PATH updated — open a new terminal'), innerW));
  const dirs = Array.isArray(item.dirs) ? item.dirs : [];
  if (dirs.length > 0) {
    content.push(kvRow('Entries', theme.subtle(String(dirs.length)), innerW));
    const maxList = Math.max(2, innerH - 11);
    for (const d of dirs.slice(0, maxList)) {
      content.push(' ' + truncateVisible(theme.muted(`• ${sanitizeText(d)}`), innerW - 2));
    }
    if (dirs.length > maxList) {
      content.push(' ' + theme.muted(`… and ${dirs.length - maxList} more`));
    }
  } else if (item.addPathDir || item.path) {
    content.push(kvRow('Path', theme.muted(sanitizeText(item.addPathDir || item.path)), innerW));
  }
  if (item.detail) {
    content.push('');
    pushWrapped(content, item.detail, innerW, theme.subtle);
  }
}
