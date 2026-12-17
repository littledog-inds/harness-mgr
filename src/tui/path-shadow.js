// "Multiple hm installs on PATH" modal (#519): pure renderer and option list.

import { c, theme, BOX, getIconMode, getUiGlyphs, renderBox, sanitizeText, truncateVisible, wrapText } from '../ansi.js';
import { buildModalFooter } from './primitives.js';

export const PATH_SHADOW_OPTIONS = Object.freeze([
  Object.freeze({ id: 'cleanup', key: 'f', label: 'Clean up (choose which to keep, then confirm)' }),
  Object.freeze({ id: 'copy', key: 'c', label: 'Copy cleanup command' }),
  Object.freeze({ id: 'doctor', key: 'd', label: 'Open Doctor on hm-shadowed' }),
  Object.freeze({ id: 'silence', key: 's', label: "Don't remind me for this install set" }),
  Object.freeze({ id: 'dismiss', key: 'Esc', label: 'Dismiss' }),
]);

/**
 * @param {{ found: { active: any, shadowed: any[] }, selected: number, scroll?: number }} pm
 * @param {number} totalW
 * @param {number} totalH
 * @param {{ maxScroll?: number } | null} [meta]
 * @returns {{ lines: string[], firstOptionOffset: number }}
 */
export function buildPathShadowModal(pm, totalW, totalH, meta = null) {
  const safeW = Math.max(40, Math.floor(Number(totalW) || 80));
  const safeH = Math.max(10, Math.floor(Number(totalH) || 24));
  const boxW = Math.min(safeW, 78);
  const innerW = boxW - 2;
  const isAscii = getIconMode() === 'ascii';
  const g = getUiGlyphs(isAscii);
  const clean = (v) => {
    const s = sanitizeText(String(v ?? ''));
    return isAscii ? s.replace(/[^\x20-\x7e]/g, '?') : s;
  };

  const rows = [];
  const addInstall = (role, color, inst) => {
    const version = inst?.version ? `v${clean(inst.version)}` : 'version unknown';
    rows.push(` ${color(c.bold(role.padEnd(9)))}${theme.text(`${clean(inst?.installType || 'manual')}  ${version}`)}${inst?.stale ? theme.err('  stale') : ''}`);
    for (const part of wrapText(clean(inst?.execPath || inst?.installDir || 'unknown'), innerW - 4)) {
      rows.push(`   ${theme.muted(part)}`);
    }
  };
  addInstall('ACTIVE', theme.ok, pm.found.active);
  for (const inst of pm.found.shadowed) addInstall('SHADOWED', theme.warn, inst);

  // Options stay on screen; only the install list scrolls.
  const chrome = PATH_SHADOW_OPTIONS.length + 4; // borders, rule, hint
  const listH = Math.max(1, Math.min(rows.length, safeH - chrome));
  const maxScroll = Math.max(0, rows.length - listH);
  const scroll = Math.max(0, Math.min(Math.floor(Number(pm.scroll) || 0), maxScroll));
  if (meta) meta.maxScroll = maxScroll;

  const content = rows.slice(scroll, scroll + listH);
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
  const firstOptionOffset = 1 + content.length;
  PATH_SHADOW_OPTIONS.forEach((opt, i) => {
    const marker = i === pm.selected ? theme.accent('>') : ' ';
    const label = i === pm.selected ? c.bold(theme.text(opt.label)) : theme.subtle(opt.label);
    content.push(truncateVisible(` ${marker} ${theme.keyCap(opt.key)} ${label}`, innerW));
  });
  content.push(buildModalFooter([` ${theme.keyCap(g.arrowsUD)} ${theme.subtle('select')}  ${theme.keyCap('Enter')} ${theme.subtle('run')}`], innerW));

  const lines = renderBox({
    title: c.bold(theme.warn('Multiple hm installs on PATH')),
    rightTitle: maxScroll > 0 ? theme.muted('PgUp/PgDn') : '',
    width: boxW,
    height: content.length + 2,
    content,
    focused: true,
  });
  return { lines, firstOptionOffset };
}
