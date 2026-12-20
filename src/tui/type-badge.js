import { getIconMode, theme } from '../ansi.js';

// One BMP Nerd Font glyph or one fallback cell, one space, then the label.
const TYPES = {
  cli:     { label: 'CLI',   nerd: '\uf489', unicode: '›', ascii: '$' }, // terminal
  tui:     { label: 'TUI',   nerd: '\uf0db', unicode: '▤', ascii: '%' }, // columns
  app:     { label: 'APP',   nerd: '\uf108', unicode: '▣', ascii: '@' }, // desktop
  utility: { label: 'UTIL',  nerd: '\uf0ad', unicode: '⚙', ascii: '#' }, // wrench
  mcp:     { label: 'MCP',   nerd: '\uf0e8', unicode: '◇', ascii: '&' }, // sitemap
  skill:   { label: 'SKILL', nerd: '\uf005', unicode: '★', ascii: '*' }, // star
  lsp:     { label: 'LSP',   nerd: '\uf121', unicode: 'λ', ascii: '/' }, // code
};

/** @param {string} kind */
export function typeIcon(kind) {
  return Object.hasOwn(TYPES, kind) ? TYPES[kind][getIconMode()] : '';
}

/** @param {string} kind @param {string} [description] */
export function typeBadge(kind, description) {
  const key = Object.hasOwn(TYPES, kind) ? kind : 'cli';
  return theme.types[key](`${typeIcon(key)} ${description ?? TYPES[key].label}`);
}
